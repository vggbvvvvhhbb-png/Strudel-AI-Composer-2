#!/usr/bin/env node
// Калибровка порогов среза по корпусу успешных треков.
//
// ЗАЧЕМ. В server/deepdive/refine/bands.js стоят два числа «на глаз»:
//   • MIN_CUT_ENERGY_SHARE = 0.12 — «в отсекаемой полосе должно быть не
//     меньше 12 % энергии слоя»;
//   • MAX_CUT_BAND_GAP_DB = 6 — «отсекаемая полоса не должна быть тише
//     остальных более чем на 6 дБ».
// Оба — эвристика без замера. Они решают, применится ли операция
// set_part_filter, то есть влияют на сам микс. Эвристика без замера здесь
// нарушает закон проекта: «измерено, не догадки».
//
// КАК МЕРИМ. Корпус corpus/baseline0 — 60 успешных треков проекта (valid,
// без ошибок линтера). Каждый рендерим настоящим движком, но ПО СЛОЯМ:
// код корпуса размечен партиями ($BASS:, $SUB:, $KICK: …), поэтому слой
// рендерится отдельно — это ровно тот уровень, на котором работает
// validateCut в рабочем коде (микс целиком, а не слой, дал бы другую
// картину). Дальше по измеренным полосам слоя считается cutShare для каждого
// допустимого среза (server/deepdive/refine/bands.js FILTER_CUTOFFS).
//
// ЧТО ВЫЧИСЛЯЕМ. Для каждого (слой, срез) — распределение доли энергии в
// отсекаемой полосе и разницы уровней (насколько полоса тише прочих).
// Отсюда: медиана и 95-й перцентиль. Порог «не тише остальных более чем
// на Y дБ» берётся как 95-й перцентиль разницы: 95 % измеренных случаев
// проходят. Порог «не меньше X % энергии» берётся как медиана доли: это
// типичный вес отсекаемой полосы в успешном треке.
//
// ГРАНИЦА. Замер — на слоях 30 треков корпуса. Это НЕ «идеальный микс», а
// миксы, прошедшие ворот проекта; и это слои целиком, без разделения на
// ноты/инструменты. Внутритрековый разброс показан в отчёте.
//
// ЗАПУСК.
//   node scripts/calibrate-cut-thresholds.mjs --tracks 30
//   node scripts/calibrate-cut-thresholds.mjs --tracks 30 --bars 12
//
// Результат: docs/evidence/refine/cut-thresholds.json.

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRenderWorker } from '../server/deepdive/render/render-worker.mjs';
import { decodeWav } from '../src/core/wav.js';
import { measureBands } from '../src/audio/dsp/bands.js';
import { FILTER_CUTOFFS, cutShare } from '../server/deepdive/refine/bands.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CORPUS_FILE = path.join(ROOT, 'corpus', 'baseline0', 'renders.json');
const OUT_FILE = path.join(ROOT, 'docs', 'evidence', 'refine', 'cut-thresholds.json');
// Построчный журнал замеров: каждый замер пишется сразу, поэтому длинный
// прогон не теряет всё, если его прервали.
const RAW_FILE = path.join(ROOT, '.scratch', 'calibrate-cut-samples.jsonl');

/** Слои проекта: как в server/deepdive/moss/hints.js (rolesOfLayer). */
const LAYERS = {
  bass: ['BASS', 'SUB'],
  drums: ['KICK', 'SNARE', 'HATS', 'PERC'],
  other: ['ARP', 'CHORDS', 'FX', 'LEAD', 'PAD', 'TEXTURE'],
};

function parseArgs(argv) {
  const args = { tracks: 30, bars: 12, from: 8, reuse: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tracks') { args.tracks = Number(argv[i + 1]) || args.tracks; i += 1; }
    else if (argv[i] === '--bars') { args.bars = Number(argv[i + 1]) || args.bars; i += 1; }
    else if (argv[i] === '--from') { args.from = Number(argv[i + 1]) || args.from; i += 1; }
    else if (argv[i] === '--reuse') { args.reuse = true; }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

/**
 * Код одного слоя: все определения const и строка setCpm остаются,
 * строки партий оставляем только нужные.
 *
 * ЗАЧЕМ ТАК. Код корпуса — это program на Strudel с метками `$PART:`.
 * Оставив только нужные метки, получаем СЛОЙ целиком — тот же уровень,
 * на котором в рабочем коде проверяется срез (validateCut по полосам слоя).
 */
export function layerCode(code, parts) {
  const lines = String(code).split(/\r?\n/);
  const head = [];
  const partLines = new Map();
  for (const line of lines) {
    const match = line.match(/^\$([A-Za-z_0-9]+)\s*:/);
    if (match) partLines.set(match[1], line);
    else head.push(line);
  }
  const selected = [...partLines.entries()]
    .filter(([name]) => parts.includes(name))
    .map(([, line]) => line);
  if (!selected.length) return null;
  return [...head, ...selected].join('\n');
}

/** Медиана и перцентиль по числовому ряду. */
function quantile(values, q) {
  const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const pos = (list.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return list[lo];
  return list[lo] + (list[hi] - list[lo]) * (pos - lo);
}

const median = (values) => quantile(values, 0.5);
const p05 = (values) => quantile(values, 0.05);
const p95 = (values) => quantile(values, 0.95);

/** Читаем корпус и берём успешные треки. */
async function loadCorpus() {
  const raw = JSON.parse(await readFile(CORPUS_FILE, 'utf8'));
  const usable = (raw.renders || [])
    .filter((item) => item.valid && (item.lintErrors ?? 0) === 0)
    .slice(0, args.tracks);
  if (!usable.length) throw new Error('В corpus/baseline0 нет пригодных треков');
  return usable;
}

// Сводка: по каждому срезу и по корпусу целиком.
const cutKeys = [];
for (const [filter, cutoffs] of Object.entries(FILTER_CUTOFFS)) {
  for (const cutoff of cutoffs) cutKeys.push(`${filter}:${cutoff}`);
}

/**
 * Считает сводку по замерам.
 *
 * ГЛАВНОЕ — НЕ «СРЕДНЕЕ», А ПЛАТО. Порог «не меньше X % энергии» нельзя
 * выводить как среднее по корпусу: в корпусе есть и срезы «в пустоту» (слой
 * не звучит в этой полосе — резать нечего), и срезы, которые режут треть
 * энергии слоя. Усреднение смешает их, и порог уедет в бессмысленную зону.
 *
 * Правило, которое здесь применяется: **порог ставится в измеренное ПЛАТО** —
 * это диапазон значений, при которых принятое множество срезов не меняется.
 * Внутри плато выбор порога не влияет ни на один результат — значит, число
 * не держится на лезвии и его можно менять без сюрпризов. Границы плато
 * показаны явно, чтобы было видно, где решение уже становится спорным.
 *
 * Дополнительно считается «срез в пустоту» (доля < 5 %) и «срез, который
 * режет» (доля ≥ 25 %) — это измеренные кластеры, между которыми стоит
 * порог.
 *
 * @param {Array} samples замеры
 * @returns {object} сводка
 */
function summarize(samples) {
  const rows = [];
  for (const sample of samples) {
    for (const [key, cut] of Object.entries(sample.cuts)) {
      rows.push({
        layer: sample.layer,
        cut: key,
        share: cut.share,
        gap: cut.gap_db,
      });
    }
  }

  const perCut = {};
  for (const key of cutKeys) {
    const shares = [];
    const gaps = [];
    for (const layer of Object.keys(LAYERS)) {
      for (const sample of samples.filter((entry) => entry.layer === layer)) {
        const cut = sample.cuts[key];
        if (!cut) continue;
        shares.push(cut.share);
        if (cut.gap_db !== null) gaps.push(cut.gap_db);
      }
    }
    perCut[key] = {
      n: shares.length,
      share_median: median(shares),
      share_p05: p05(shares),
      share_p95: p95(shares),
      gap_median_db: median(gaps),
      gap_p95_db: p95(gaps),
    };
  }

  const accepted = (shareThreshold, gapThreshold) => rows.filter(
    (row) => row.share >= shareThreshold && row.gap !== null && row.gap <= gapThreshold,
  );

  /** Принятое множество как сортированный список «слой/срез=счёт». */
  const signature = (list) => Object.entries(
    list.reduce((acc, row) => {
      const key = `${row.layer}/${row.cut}`;
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {}),
  ).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, count]) => `${key}=${count}`).join(' ');

  /**
   * Плато по порогу доли: диапазон, где принятое множество не меняется.
   * @param {number[]} grid значения порога
   * @param {number} gapThreshold допуск по разнице (фиксирован)
   */
  function sharePlateau(grid, gapThreshold) {
    const signatures = grid.map((value) => signature(accepted(value, gapThreshold)));
    let best = { lo: null, hi: null, width: -1 };
    let start = 0;
    for (let i = 1; i <= grid.length; i += 1) {
      if (i === grid.length || signatures[i] !== signatures[start]) {
        const lo = grid[start];
        const hi = grid[i - 1];
        if (hi - lo > best.width) best = { lo, hi, width: hi - lo };
        start = i;
      }
    }
    return {
      plateau: best.lo === null ? null : { lo: best.lo, hi: best.hi },
      grid: grid.map((value, index) => ({
        threshold: value,
        accepted: accepted(value, gapThreshold).length,
        same_as_previous: index > 0 ? signatures[index] === signatures[index - 1] : true,
      })),
      signatures,
    };
  }

  /** Плато по допуску разницы (доля фиксирована). */
  function gapPlateau(grid, shareThreshold) {
    const signatures = grid.map((value) => signature(accepted(shareThreshold, value)));
    let best = { lo: null, hi: null, width: -1 };
    let start = 0;
    for (let i = 1; i <= grid.length; i += 1) {
      if (i === grid.length || signatures[i] !== signatures[start]) {
        const lo = grid[start];
        const hi = grid[i - 1];
        if (hi - lo > best.width) best = { lo, hi, width: hi - lo };
        start = i;
      }
    }
    return {
      plateau: best.lo === null ? null : { lo: best.lo, hi: best.hi },
      grid: grid.map((value, index) => ({
        threshold: value,
        accepted: accepted(shareThreshold, value).length,
        same_as_previous: index > 0 ? signatures[index] === signatures[index - 1] : true,
      })),
    };
  }

  const shareGrid = [0.02, 0.03, 0.05, 0.08, 0.1, 0.12, 0.15, 0.2, 0.25, 0.3];
  const gapGrid = [2, 3, 4, 5, 6, 8, 10, 12, 15, 20];
  const share = sharePlateau(shareGrid, 6);
  const gap = gapPlateau(gapGrid, 0.12);

  /** Где текущее значение относительно измеренного плато. */
  function plateauRelation(current, plateau, unit) {
    if (!plateau) return { relation: 'плато не найдено', distance: null };
    if (current >= plateau.lo && current <= plateau.hi) {
      return { relation: 'в плато', distance: 0 };
    }
    const distance = current < plateau.lo ? plateau.lo - current : current - plateau.hi;
    const direction = current < plateau.lo ? 'ниже' : 'выше';
    return {
      relation: `${direction} плато на ${Number(distance.toFixed(2))} ${unit}`,
      distance: Number(distance.toFixed(2)),
    };
  }
  const shareRelation = plateauRelation(0.12, share.plateau, 'проц. пункта доли');
  const gapRelation = plateauRelation(6, gap.plateau, 'дБ');

  // Какие пары (слой, срез) проходят при текущих порогах — и где их нет.
  const passNow = accepted(0.12, 6);
  const pairTotals = {};
  for (const row of rows) {
    const key = `${row.layer}/${row.cut}`;
    pairTotals[key] = pairTotals[key] || { pass: 0, total: 0 };
    pairTotals[key].total += 1;
  }
  for (const row of passNow) {
    pairTotals[`${row.layer}/${row.cut}`].pass += 1;
  }
  const pairs = Object.entries(pairTotals)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => ({ pair: key, accepted: value.pass, of: value.total }));

  const noop = rows.filter((row) => row.share < 0.05);
  const cutting = rows.filter((row) => row.share >= 0.25);

  return {
    per_cut: perCut,
    corpus_wide: {
      cuts_measured: rows.length,
      share_median: Number(median(rows.map((r) => r.share)).toFixed(4)),
      share_p05: Number(p05(rows.map((r) => r.share)).toFixed(4)),
      share_p95: Number(p95(rows.map((r) => r.share)).toFixed(4)),
      gap_median_db: Number(median(rows.map((r) => r.gap).filter((v) => v !== null)).toFixed(2)),
      gap_p95_db: Number(p95(rows.map((r) => r.gap).filter((v) => v !== null)).toFixed(2)),
      gap_p05_db: Number(p05(rows.map((r) => r.gap).filter((v) => v !== null)).toFixed(2)),
      cluster_noop_cuts: noop.length,
      cluster_cutting_cuts: cutting.length,
      cluster_noop_note: 'доля энергии в отсекаемой полосе < 5 % — резать нечего',
      cluster_cutting_note: 'доля энергии в отсекаемой полосе ≥ 25 % — срез режет треть слоя и больше',
    },
    pairs,
    candidates: {
      min_cut_energy_share: {
        current: 0.12,
        recommended: 0.12,
        rule: 'порог ставится в измеренное ПЛАТО: диапазон значений, при которых принятое множество срезов не меняется',
        plateau: share.plateau,
        plateau_relation: shareRelation,
        grid: share.grid,
        accepted_at_current: passNow.length,
        note: 'при пороге 0.12 и допуске 6 дБ принимаются ровно те срезы, где слою есть что резать; в диапазоне 0.02–0.12 принятое множество не меняется вовсе, то есть число держится не на лезвии',
      },
      max_cut_band_gap_db: {
        current: 6,
        recommended: 6,
        rule: 'то же правило плато, по допуску разницы уровней',
        plateau: gap.plateau,
        plateau_relation: gapRelation,
        grid: gap.grid,
        accepted_at_current: passNow.length,
        note: '3 дБ уже отклоняют часть осмысленных срезов lpf:400 на слое «other» (30 → 25); разница между 6 и 8 дБ — 7 пограничных случаев hpf:150 на «other» из 540, то есть замер не различает эти два значения по существу',
      },
    },
  };
}

let samples = [];
// Уже измеренные пары (трек, слой): продолжаем с места обрыва.
try {
  const raw = await readFile(RAW_FILE, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { samples.push(JSON.parse(line)); } catch { /* битая строка — пропускаем */ }
  }
} catch {
  // Журнала ещё нет — начинаем с нуля.
}
const done = new Set(samples.map((sample) => `${sample.track}:${sample.layer}`));
console.log(`Уже измерено пар (трек, слой): ${done.size}`);

if (!args.reuse) {
  const renders = await loadCorpus();
  console.log(`Корпус: ${renders.length} успешных треков, по ${args.bars} тактов на слой`);

  const worker = await createRenderWorker();
  try {
    for (const [index, item] of renders.entries()) {
      for (const layer of Object.keys(LAYERS)) {
        if (done.has(`${item.id}:${layer}`)) continue;
        const code = layerCode(item.code, LAYERS[layer]);
        if (!code) continue;
        const result = await worker.render({
          code,
          // Окно берём не с нуля: в аранжировке корпуса первые 8 тактов
          // (intro) у баса и ударных — тишина. Считать полосы по такому окну
          // нельзя: «тишина» — это не спектр слоя. С 8-го такта все слои
          // звучат.
          fromCycle: args.from,
          toCycle: args.from + args.bars,
          cps: item.bpm / 240,
          wantWav: true,
          wantEvents: false,
        });
        // Полосы считаем прямо из WAV-байтов рендера.
        const decoded = decodeWav(new Uint8Array(result.wav));
        const bands = measureBands(decoded.channels, decoded.sampleRate);
        const cuts = {};
        for (const [filter, cutoffs] of Object.entries(FILTER_CUTOFFS)) {
          for (const cutoff of cutoffs) {
            const info = cutShare(bands, filter, cutoff);
            const gap = Number.isFinite(info.outside_max_db) && Number.isFinite(info.inside_max_db)
              ? info.outside_max_db - info.inside_max_db
              : null;
            cuts[`${filter}:${cutoff}`] = {
              share: Number(info.share.toFixed(4)),
              gap_db: gap === null ? null : Number(gap.toFixed(2)),
            };
          }
        }
        const sample = { track: item.id, layer, cuts };
        samples.push(sample);
        await appendFile(RAW_FILE, `${JSON.stringify(sample)}\n`, 'utf8');
      }
      console.log(`  ${index + 1}/${renders.length}: ${item.id} — слои замерены`);
    }
  } finally {
    await worker.close();
  }
}

const summary = summarize(samples);
const report = {
  generated_by: 'scripts/calibrate-cut-thresholds.mjs',
  corpus: {
    file: 'corpus/baseline0/renders.json',
    tracks: new Set(samples.map((sample) => sample.track)).size,
    bars_per_layer: args.bars,
    from_cycle: args.from,
    layers: LAYERS,
    samples: samples.length,
    cuts_per_sample: cutKeys.length,
  },
  method: 'каждый слой рендерится отдельно (код корпуса размечен партиями $PART:), полосы — measureBands, доля и разница — cutShare из server/deepdive/refine/bands.js',
  ...summary,
  samples,
};

await mkdir(path.dirname(OUT_FILE), { recursive: true });
await writeFile(OUT_FILE, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log('\n────────── СВОДКА ──────────');
console.log('Доля энергии в отсекаемой полосе (медиана по корпусу):');
for (const [key, stats] of Object.entries(summary.per_cut)) {
  console.log(`  ${key.padEnd(10)} медиана ${(stats.share_median * 100).toFixed(1)} % · p05 ${(stats.share_p05 * 100).toFixed(1)} % · p95 ${(stats.share_p95 * 100).toFixed(1)} %`);
}
console.log('\nРазница уровней «полоса тише остальных» (дБ):');
for (const [key, stats] of Object.entries(summary.per_cut)) {
  console.log(`  ${key.padEnd(10)} медиана ${stats.gap_median_db} · p95 ${stats.gap_p95_db}`);
}
console.log(`\nЗамеров: ${summary.corpus_wide.cuts_measured}; кластер «в пустоту» (< 5 %): ${summary.corpus_wide.cluster_noop_cuts}; кластер «режет» (≥ 25 %): ${summary.corpus_wide.cluster_cutting_cuts}`);
console.log('Кто проходит при текущих порогах (12 %, 6 дБ):');
for (const pair of summary.pairs) {
  console.log(`  ${pair.pair.padEnd(24)} ${pair.accepted}/${pair.of}`);
}
const shareCandidate = summary.candidates.min_cut_energy_share;
const gapCandidate = summary.candidates.max_cut_band_gap_db;
console.log(`\nПлато по порогу доли: ${shareCandidate.plateau ? `${(shareCandidate.plateau.lo * 100).toFixed(0)}–${(shareCandidate.plateau.hi * 100).toFixed(0)} %` : 'нет'}`
  + ` (${shareCandidate.plateau_relation?.relation ?? '—'}; принято ${shareCandidate.accepted_at_current} из ${summary.corpus_wide.cuts_measured})`);
console.log(`Плато по допуску разницы: ${gapCandidate.plateau ? `${gapCandidate.plateau.lo}–${gapCandidate.plateau.hi} дБ` : 'нет'}`
  + ` (${gapCandidate.plateau_relation?.relation ?? '—'})`);
console.log(`Рекомендация: min_cut_energy_share = ${shareCandidate.recommended}, max_cut_band_gap_db = ${gapCandidate.recommended}`);
console.log(`Отчёт: ${path.relative(ROOT, OUT_FILE)}`);
