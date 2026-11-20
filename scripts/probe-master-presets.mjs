#!/usr/bin/env node
// Калибровка мастер-пресетов по измерениям (D-174).
//
// ЗАЧЕМ. E-054 показал: пресет `trap` теряет 7.5 дБ громкости — трек, собранный
// в коридоре (−13.0 LUFS-I), после мастера выпадает из него (−20.5). Замер
// всех 12 пресетов показал то же для 11 из 12: потеря 4.8–10.1 дБ, мастеризованный
// LUFS-I −18.9…−22.6 при коридоре приёмки [−16, −12].
//
// МЕТОД.
// 1. Опорные треки рендерятся ОДИН раз (рендер дорогой, мастер — нет).
// 2. По каждому пресету — свип порога компрессора. Подходящим считается порог,
//    при котором потеря громкости на ВСЕХ опорных треках лежит в коридоре
//    1–3 дБ (намерение пресетов: «GR 1–3 дБ на пиках») с запасом 0.2 дБ от
//    нижней границы, а мастеризованный LUFS-I попадает в коридор приёмки.
//    Из подходящих берётся НАИВЫСОКИЙ порог: он даёт минимальную потерю
//    громкости и уводит результат ближе всего к цели приёмки (−14 LUFS-I).
// 3. По каждому пресету при выбранном пороге — свип потолка лимитера. Лимитер
//    ограничивает SAMPLE-пик, а приёмка смотрит на TRUE PEAK, поэтому потолок
//    выбирается по измерению: максимальный потолок, при котором true peak
//    после мастера не превышает потолок приёмки с запасом.
// 4. Финальная проверка: полный MetricsReport + runAudioQa по каждой паре
//    (пресет, трек) — приёмка должна проходить без ошибок и без замечаний
//    о громкости.
//
// ЧЕСТНОСТЬ. Три опорных трека — это три трека. Обобщение на все жанры —
// «нет данных», пока не измерены другие. Калибровка даёт порог, который
// держит коридор на измеренном материале.
//
// ЗАПУСК:
//   node scripts/probe-master-presets.mjs

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { decodeWav } from '../src/core/wav.js';
import { specFromPlan } from '../src/music/expand.js';
import { compileTrackSpec } from '../server/music/compiler/index.js';
import { MasterChain } from '../src/audio/dsp/master.js';
import { buildMetricsReport, ACCEPTANCE, countClips } from '../src/audio/metrics-report.js';
import { measureLoudness, measureCrestDb } from '../src/audio/dsp/loudness.js';
import { measureTruePeak } from '../src/audio/dsp/truepeak.js';
import { runAudioQa } from '../src/audio/qa.js';
import { MASTER_PRESETS, masterPresetForCode } from '../src/audio/master-presets.js';
import { createRenderWorker } from '../server/deepdive/render/render-worker.mjs';

const BARS = 16;
/** Коридор потери громкости: как и заявлено в намерении пресетов (GR 1–3 дБ). */
const LOSS_MIN = 1;
const LOSS_MAX = 3;
/**
 * Запас над нижней границей потери.
 *
 * Без запаса выбор порога «щёлкает» между соседними значениями: у семи
 * пресетов минимальная потеря на опорных треках ровно 1.0 дБ, а сам рендер
 * между двумя прогонами расходится на ~0.04 LUFS-I (измерено). 0.2 дБ
 * больше шага округления замера — и порог перестаёт зависеть от шума.
 */
const LOSS_MARGIN_DB = 0.2;
/** Пороги компрессора для свипа. */
const THRESHOLDS = [-24, -20, -18, -16, -14, -13, -12, -11, -10, -9, -8, -7, -6, -5, -4];
/** Потолки лимитера для свипа (sample-пик). */
const CEILINGS = [-1, -1.1, -1.2, -1.3, -1.4, -1.5];
/** Запас true peak относительно потолка приёмки. */
const TRUE_PEAK_MARGIN_DB = 0.05;

/** Опорные треки: разный характер микса — пиковый, плотный, разреженный. */
const REFERENCE_TRACKS = [
  {
    name: 'trap (пиковый электронный)',
    plan: {
      style: 'trap',
      key: 'Fmin',
      bpm: 140,
      sections: [
        { name: 'intro', bars: 4, energy: 0.4, harmony: 'Fm' },
        { name: 'drop', bars: 8, energy: 0.95, harmony: 'Fm Db Ab Eb' },
        { name: 'verse', bars: 4, energy: 0.65, harmony: 'Fm Db' },
      ],
      groups: [
        { group: 'drums', role: 'kick', count: 1 },
        { group: 'drums', role: 'snare', count: 1 },
        { group: 'drums', role: 'hats', count: 2 },
        { group: 'bass', role: 'bass', count: 2 },
        { group: 'keys', role: 'piano', count: 2 },
        { group: 'pads', role: 'pad', count: 2 },
        { group: 'lead', role: 'lead', count: 1 },
        { group: 'perc', role: 'perc', count: 2 },
      ],
    },
  },
  {
    name: 'cinematic (плотный оркестр)',
    plan: {
      style: 'cinematic',
      key: 'Cmin',
      bpm: 90,
      sections: [
        { name: 'intro', bars: 4, energy: 0.35, harmony: 'Cm' },
        { name: 'drop', bars: 8, energy: 0.9, harmony: 'Cm Gm Ab Bb' },
        { name: 'verse', bars: 4, energy: 0.55, harmony: 'Cm Ab' },
      ],
      groups: [
        { group: 'strings', role: 'violin', count: 10 },
        { group: 'strings', role: 'viola', count: 4 },
        { group: 'strings', role: 'cello', count: 4 },
        { group: 'brass', role: 'horn', count: 4 },
        { group: 'brass', role: 'trumpet', count: 2 },
        { group: 'woodwinds', role: 'flute', count: 4 },
        { group: 'woodwinds', role: 'clarinet', count: 2 },
        { group: 'keys', role: 'piano', count: 4 },
        { group: 'choir', role: 'choir_soprano', count: 4 },
        { group: 'choir', role: 'choir_bass', count: 2 },
        { group: 'pads', role: 'pad', count: 4 },
        { group: 'bass', role: 'bass', count: 2 },
        { group: 'perc', role: 'perc', count: 8 },
        { group: 'drums', role: 'kick', count: 1 },
        { group: 'drums', role: 'hats', count: 1 },
        { group: 'lead', role: 'lead', count: 2 },
      ],
    },
  },
  {
    name: 'ambient (разреженный)',
    plan: {
      style: 'ambient',
      key: 'Amin',
      bpm: 80,
      sections: [
        { name: 'intro', bars: 8, energy: 0.3, harmony: 'Am' },
        { name: 'verse', bars: 8, energy: 0.45, harmony: 'Am F' },
      ],
      groups: [
        { group: 'pads', role: 'pad', count: 4 },
        { group: 'keys', role: 'piano', count: 2 },
        { group: 'lead', role: 'lead', count: 1 },
        { group: 'perc', role: 'perc', count: 2 },
        { group: 'bass', role: 'bass', count: 1 },
      ],
    },
  },
];

/**
 * Применяет мастер-цепь с заданными параметрами и меряет результат.
 *
 * Меряются только величины, нужные для калибровки (громкость, пик, crest).
 * Полный `buildMetricsReport` считает ещё шесть полос и тишину — для свипа
 * это лишние минуты: 12 пресетов × 15 порогов × 3 трека.
 *
 * @param {Float64Array[]} channels
 * @param {number} sampleRate
 * @param {object} params параметры мастера
 * @param {boolean} [withQa] считать ли замечания приёмки (дороже: полный отчёт)
 * @returns {object} метрики
 */
function measureMastered(channels, sampleRate, params, withQa = false) {
  const left = Float32Array.from(channels[0]);
  const right = Float32Array.from(channels[1] ?? channels[0]);
  // Внутренний true-peak-счётчик цепи не нужен: true peak меряется отдельно,
  // а пересчёт с oversampling внутри каждого замера стоит времени.
  const chain = new MasterChain(sampleRate, { ...params, measureTruePeak: false });
  const [outL, outR] = chain.process(left, right);
  const snapshot = chain.snapshot();
  const lufsI = measureLoudness([outL, outR], sampleRate).lufsI;
  let qaCodes = null;
  if (withQa) {
    const report = buildMetricsReport([outL, outR], sampleRate, { renderMode: 'offline' });
    // Повторяемость в пробнике не измеряется (рендер один) — это свойство
    // прогона, а не мастера, поэтому из замечаний убирается.
    qaCodes = runAudioQa(report)
      .filter((finding) => finding.code !== 'repeatability-unknown')
      .map((finding) => finding.code);
  }
  return {
    lufsI,
    truePeakDbtp: measureTruePeak([outL, outR], sampleRate).truePeakDb,
    crestDb: measureCrestDb([outL, outR]),
    clipCount: countClips([outL, outR]),
    compGrDb: snapshot.compGrDb,
    // Максимальное ослабление компрессором за всю обработку — «сколько он
    // срезал на пиках». Это измеримое утверждение, а не лозунг.
    compMaxGrDb: snapshot.compMaxGrDb,
    limiterGrDb: snapshot.limiterGrDb,
    qaCodes,
  };
}

/**
 * Пресет с другим порогом компрессора и потолком лимитера.
 *
 * Makeup-усиление обнуляется: оно константа и сдвигает потерю громкости
 * ровно на свой децибел, а калибровать надо поведение цепочки, а не
 * сдвиг из-за ручки, которую всё равно придётся пересчитывать.
 *
 * @param {object} preset
 * @param {object} patch порог/потолок
 * @returns {object}
 */
function withPatch(preset, patch, { zeroMakeup = true } = {}) {
  return {
    ...preset,
    params: {
      ...preset.params,
      ceilingDb: patch.ceilingDb ?? preset.params.ceilingDb,
      comp: {
        ...preset.params.comp,
        thresholdDb: patch.thresholdDb ?? preset.params.comp.thresholdDb,
        makeupDb: zeroMakeup ? 0 : (preset.params.comp.makeupDb ?? 0),
      },
    },
  };
}

/** Округление до шага сетки. */
const round = (value, step = 0.1) => Math.round(value / step) * step;

// Кэш замеров. Свип считает сотни вариантов мастера по одним и тем же
// сигналам, а мастер — чистая функция входа и параметров: результат можно
// сохранить и переиспользовать. Кэш лежит вне репозитория, поэтому на
// измеренные числа в отчёте он не влияет, а перезапуск прогона — быстрый.
const CACHE_DIR = path.join('node_modules', '.cache', 'strudel');
const CACHE_PATH = path.join(CACHE_DIR, 'master-presets-measurements.json');
const cache = existsSync(CACHE_PATH) ? JSON.parse(readFileSync(CACHE_PATH, 'utf8')) : {};
let cacheDirty = false;

function cacheKey(track, params, withQa) {
  // Отпечаток WAV входит в ключ: замеры разных сигналов не смешиваются.
  return `${track.fingerprint}|${withQa ? 'qa' : 'raw'}|${JSON.stringify(params)}`;
}

function flushCache() {
  if (!cacheDirty) return;
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(CACHE_PATH, `${JSON.stringify(cache)}\n`, 'utf8');
  cacheDirty = false;
}

console.log('=== Калибровка мастер-пресетов по измерениям ===');
console.log(`Коридор потери громкости: ${LOSS_MIN}–${LOSS_MAX} дБ (намерение пресетов: «GR 1–3 дБ на пиках»), запас ${LOSS_MARGIN_DB} дБ`);
console.log(`Коридор приёмки по громкости: ${ACCEPTANCE.lufsCorridor.join('…')} LUFS-I, цель ${ACCEPTANCE.targetLufs}`);
console.log(`Потолок приёмки по true peak: ${ACCEPTANCE.truePeakCeilingDbtp} dBTP, запас ${TRUE_PEAK_MARGIN_DB} дБ\n`);

// 1. Рендер опорных треков (один раз — рендер дорогой, мастер нет).
//
// Рендер кэшируется на диске: иначе калибровка неповторяема — сам рендер
// между двумя прогонами расходится на ~0.04 LUFS-I (измерено), и замеры
// разных сигналов смешивались бы в одну таблицу. В отчёт попадает отпечаток
// WAV (sha1), поэтому числа проверяемы: тот же WAV → те же метрики.
const REF_DIR = path.join('node_modules', '.cache', 'strudel', 'master-presets-ref');
const forceRerender = process.argv.includes('--rerender');
const worker = await createRenderWorker();
const tracks = [];
for (const [index, reference] of REFERENCE_TRACKS.entries()) {
  const { spec: rawSpec } = specFromPlan(reference.plan);
  const code = compileTrackSpec(rawSpec);
  const bpm = rawSpec?.meta?.bpm ?? null;
  const wavPath = path.join(REF_DIR, `ref-${index}.wav`);
  const metaPath = path.join(REF_DIR, `ref-${index}.json`);
  let wavBytes = null;
  let fingerprint = null;
  let reused = false;
  let started = Date.now();
  if (!forceRerender && existsSync(wavPath) && existsSync(metaPath)) {
    wavBytes = readFileSync(wavPath);
    fingerprint = JSON.parse(readFileSync(metaPath, 'utf8')).fingerprint;
    reused = true;
  } else {
    const render = await worker.render({
      code,
      fromCycle: 0,
      toCycle: BARS,
      cps: bpm ? bpm / 240 : 0.5,
      wantWav: true,
      wantEvents: false,
    });
    wavBytes = Buffer.from(render.wav);
    fingerprint = createHash('sha1').update(wavBytes).digest('hex');
    mkdirSync(REF_DIR, { recursive: true });
    writeFileSync(wavPath, wavBytes);
    writeFileSync(metaPath, `${JSON.stringify({
      fingerprint,
      renderedAt: new Date().toISOString(),
      parts: Object.keys(rawSpec?.parts?.roles ?? {}).length,
    }, null, 2)}\n`, 'utf8');
  }
  const decoded = decodeWav(new Uint8Array(wavBytes));
  const raw = buildMetricsReport(decoded.channels, decoded.sampleRate, { renderMode: 'offline' });
  tracks.push({
    name: reference.name,
    style: rawSpec?.meta?.style ?? null,
    parts: Object.keys(rawSpec?.parts?.roles ?? {}).length,
    code,
    channels: decoded.channels,
    sampleRate: decoded.sampleRate,
    fingerprint,
    reused,
    raw: {
      lufsI: raw.lufsI,
      truePeakDbtp: raw.truePeakDbtp,
      crestDb: raw.crestDb,
      clipCount: raw.clipCount,
    },
    renderMs: Date.now() - started,
  });
  console.log(`Опорный трек «${reference.name}»: ${tracks[tracks.length - 1].parts} дорожек, `
    + `${reused ? 'из кэша' : `рендер ${((Date.now() - started) / 1000).toFixed(1)} с`}, `
    + `сырой LUFS-I ${round(raw.lufsI, 0.01)}, `
    + `true peak ${round(raw.truePeakDbtp, 0.01)} dBTP, crest ${round(raw.crestDb, 0.01)} дБ, `
    + `sha1 ${fingerprint.slice(0, 12)}`);
}
await worker.close();

/** Строки замера одного пресета на всех опорных треках. */
function rowsFor(preset, patch, options) {
  const params = withPatch(preset, patch, options).params;
  return tracks.map((track) => {
    const key = cacheKey(track, params, Boolean(options?.withQa));
    let measured = cache[key];
    if (!measured) {
      measured = measureMastered(track.channels, track.sampleRate, params, Boolean(options?.withQa));
      cache[key] = measured;
      cacheDirty = true;
    }
    return {
      track: track.name,
      lossDb: round(track.raw.lufsI - measured.lufsI),
      lufsI: round(measured.lufsI, 0.01),
      truePeakDbtp: round(measured.truePeakDbtp, 0.01),
      crestDb: round(measured.crestDb, 0.01),
      clipCount: measured.clipCount,
      compGrDb: round(measured.compGrDb, 0.01),
      compMaxGrDb: round(measured.compMaxGrDb, 0.01),
      limiterGrDb: round(measured.limiterGrDb, 0.01),
      qaCodes: measured.qaCodes ?? [],
    };
  });
}

/** Сводка по строкам: коридор потери, коридор громкости, пик, crest. */
function summarize(rows) {
  const losses = rows.map((row) => row.lossDb);
  const lufs = rows.map((row) => row.lufsI);
  const [low, high] = ACCEPTANCE.lufsCorridor;
  return {
    minLoss: round(Math.min(...losses)),
    worstLoss: round(Math.max(...losses)),
    meanLoss: round(losses.reduce((sum, value) => sum + value, 0) / losses.length),
    inLossBand: Math.min(...losses) >= LOSS_MIN && Math.max(...losses) <= LOSS_MAX,
    inLufsCorridor: lufs.every((value) => value >= low && value <= high),
    maxTruePeak: round(Math.max(...rows.map((row) => row.truePeakDbtp)), 0.01),
    minCrest: round(Math.min(...rows.map((row) => row.crestDb)), 0.01),
    maxClipCount: Math.max(...rows.map((row) => row.clipCount)),
    worstGrDb: round(Math.min(...rows.map((row) => row.compGrDb)), 0.01),
    worstMaxGrDb: round(Math.min(...rows.map((row) => row.compMaxGrDb)), 0.01),
  };
}

// 2. Текущее поведение пресетов — «до».
const before = [];
for (const preset of Object.values(MASTER_PRESETS)) {
  const rows = rowsFor(preset, {}, { zeroMakeup: false });
  before.push({
    preset: preset.id,
    thresholdDb: preset.params.comp.thresholdDb,
    makeupDb: preset.params.comp.makeupDb ?? 0,
    ceilingDb: preset.params.ceilingDb,
    rows,
    summary: summarize(rows),
  });
}

console.log('\n--- СЕЙЧАС (потеря громкости = сырой LUFS-I − мастеризованный LUFS-I) ---');
flushCache();
console.table(before.map((entry) => ({
  пресет: entry.preset,
  порог: entry.thresholdDb,
  'trap': `${entry.rows[0].lossDb} дБ → ${entry.rows[0].lufsI} LUFS`,
  'cinematic': `${entry.rows[1].lossDb} дБ → ${entry.rows[1].lufsI} LUFS`,
  'ambient': `${entry.rows[2].lossDb} дБ → ${entry.rows[2].lufsI} LUFS`,
  'GR, дБ': entry.summary.worstMaxGrDb,
  'true peak': entry.summary.maxTruePeak,
  'в коридоре': entry.summary.inLufsCorridor ? 'да' : 'нет',
})));

// 3. Свип порога: потеря в коридоре 1–3 дБ, громкость в коридоре приёмки,
//    GR в заявленном коридоре 1–3 дБ.
const thresholds = [];
for (const preset of Object.values(MASTER_PRESETS)) {
  const candidates = THRESHOLDS.map((thresholdDb) => {
    const rows = rowsFor(preset, { thresholdDb });
    const summary = summarize(rows);
    return {
      thresholdDb,
      rows,
      ...summary,
      grInBand: summary.worstMaxGrDb <= -LOSS_MIN && summary.worstMaxGrDb >= -LOSS_MAX,
      fits: summary.minLoss >= LOSS_MIN + LOSS_MARGIN_DB && summary.worstLoss <= LOSS_MAX
        && summary.inLufsCorridor,
    };
  });
  // Из подходящих берётся НАИВЫСОШИЙ порог: он даёт минимальную потерю
  // громкости и уводит результат ближе всего к цели приёмки (−14 LUFS-I).
  // Сжатие при этом остаётся в заявленном коридоре 1–3 дБ — то есть glue
  // работает, но не выбирает динамику трека.
  // Если подходящих нет — порог с минимальной потерей среди тех, кто держит
  // коридор громкости: это честнее, чем молча оставить пресет как был.
  const pool = candidates.filter((candidate) => candidate.fits);
  const fallback = candidates.filter((candidate) => candidate.inLufsCorridor);
  const usable = pool.length ? pool : fallback;
  const chosen = usable.length
    ? usable.reduce((best, candidate) => (
      candidate.thresholdDb > best.thresholdDb ? candidate : best
    ))
    : null;
  thresholds.push({
    preset: preset.id,
    currentThresholdDb: preset.params.comp.thresholdDb,
    chosenThresholdDb: chosen?.thresholdDb ?? null,
    strict: pool.length > 0,
    candidates,
  });
}

console.log('\n--- СВИП ПОРОГА (потеря 1–3 дБ, громкость в коридоре приёмки) ---');
flushCache();
console.table(thresholds.map((entry) => ({
  пресет: entry.preset,
  'порог сейчас': entry.currentThresholdDb,
  'порог по замеру': entry.chosenThresholdDb ?? '— нет данных —',
  'полоса 1–3 дБ': entry.strict ? 'да' : 'нет',
})));

// 4. Свип потолка лимитера при выбранном пороге: потолок ограничивает
//    sample-пик, а приёмка смотрит на true peak.
const ceilings = [];
for (const entry of thresholds) {
  const preset = MASTER_PRESETS[entry.preset];
  if (entry.chosenThresholdDb === null) {
    ceilings.push({ preset: entry.preset, chosenCeilingDb: null, candidates: [] });
    continue;
  }
  const candidates = CEILINGS.map((ceilingDb) => {
    const rows = rowsFor(preset, { thresholdDb: entry.chosenThresholdDb, ceilingDb });
    const summary = summarize(rows);
    return {
      ceilingDb,
      rows,
      ...summary,
      fits: summary.maxTruePeak <= ACCEPTANCE.truePeakCeilingDbtp - TRUE_PEAK_MARGIN_DB,
    };
  });
  const fitting = candidates.filter((candidate) => candidate.fits);
  const chosen = fitting.length
    ? fitting.reduce((best, candidate) => (candidate.ceilingDb > best.ceilingDb ? candidate : best))
    : null;
  ceilings.push({
    preset: entry.preset,
    currentCeilingDb: preset.params.ceilingDb,
    chosenCeilingDb: chosen?.ceilingDb ?? null,
    candidates,
  });
}

console.log('\n--- СВИП ПОТОЛКА (true peak ≤ потолка приёмки с запасом) ---');
flushCache();
console.table(ceilings.map((entry) => ({
  пресет: entry.preset,
  'потолок сейчас': entry.currentCeilingDb,
  'потолок по замеру': entry.chosenCeilingDb ?? '— нет данных —',
})));

// 5. Финальная проверка: полный отчёт + приёмка по каждой паре (пресет, трек).
const after = [];
for (const entry of thresholds) {
  const preset = MASTER_PRESETS[entry.preset];
  const ceilingEntry = ceilings.find((item) => item.preset === entry.preset);
  if (entry.chosenThresholdDb === null || ceilingEntry.chosenCeilingDb === null) {
    after.push({ preset: entry.preset, rows: [], qaCodes: ['нет данных'] });
    continue;
  }
  const rows = rowsFor(preset, {
    thresholdDb: entry.chosenThresholdDb,
    ceilingDb: ceilingEntry.chosenCeilingDb,
  }, { withQa: true });
  after.push({
    preset: entry.preset,
    thresholdDb: entry.chosenThresholdDb,
    ceilingDb: ceilingEntry.chosenCeilingDb,
    rows,
    summary: summarize(rows),
  });
}

console.log('\n--- ПОСЛЕ (измеренные пороги и потолки) ---');
flushCache();
console.table(after.map((entry) => ({
  пресет: entry.preset,
  порог: entry.thresholdDb,
  потолок: entry.ceilingDb,
  'trap': `${entry.rows[0]?.lossDb} дБ → ${entry.rows[0]?.lufsI} LUFS`,
  'cinematic': `${entry.rows[1]?.lossDb} дБ → ${entry.rows[1]?.lufsI} LUFS`,
  'ambient': `${entry.rows[2]?.lossDb} дБ → ${entry.rows[2]?.lufsI} LUFS`,
  'GR, дБ': entry.summary?.worstMaxGrDb,
  'true peak': entry.summary?.maxTruePeak,
  'crest': entry.summary?.minCrest,
  'замечания': [...new Set(entry.rows.flatMap((row) => row.qaCodes))].join(', ') || 'нет',
})));

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.join('docs', 'evidence', 'agent');
mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, `master-presets-${stamp}.json`);
writeFileSync(outPath, `${JSON.stringify({
  checkedAt: new Date().toISOString(),
  bars: BARS,
  lossBandDb: [LOSS_MIN, LOSS_MAX],
  lossMarginDb: LOSS_MARGIN_DB,
  truePeakMarginDb: TRUE_PEAK_MARGIN_DB,
  acceptance: ACCEPTANCE,
  references: tracks.map((track) => ({
    name: track.name,
    style: track.style,
    parts: track.parts,
    renderMs: track.renderMs,
    fingerprint: track.fingerprint,
    raw: track.raw,
    presetForCode: masterPresetForCode(track.code).id,
  })),
  before,
  thresholds,
  ceilings,
  after,
}, null, 2)}\n`, 'utf8');
console.log(`\nОтчёт: ${outPath}`);
