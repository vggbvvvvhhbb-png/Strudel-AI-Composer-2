#!/usr/bin/env node
// Стенд точности вердиктов MOSS-Audio: треки с ИЗВЕСТНЫМ дефектом.
//
// ЗАЧЕМ. MOSS-Audio отвечает текстом («boomy bass», «muddy low-mid»).
// Мы знаем, что текст есть, но не знаем, правдив ли он. Пока это не
// измерено, оценка модели в цикле рефайна — словесная подсказка без
// основания: она либо полезна, либо это шум.
//
// КАК МЕРИМ. Берём реальный трек проекта (корпус baseline0), рендерим его
// настоящим движком и делаем копии с ОДНИМ измеренным дефектом: +6 дБ полка
// на 90 Гц, +6 дБ пик на 250 Гц, +6 дБ полка на 6 кГц, моно, перегруз.
// Каждый дефект после применения ИЗМЕРЯЕТСЯ по полосам (measureBands): если
// прирост не проявился — тест-кейс бракованный и в счёт не идёт.
//
// Что считаем попаданием.
//   • строгое — модель назвала ИМЕННО эту проблему («boomy bass» для буха,
//     «muddy low-mid» для мутной середины);
//   • широкое  — модель пожаловалась на ту же область микса (низ/верха/
//     ширина/перегруз) — это «проблема понята, формулировка не та»;
//   • новое   — жалоба есть в дефектном треке и её НЕТ в чистом контроле:
//     самое сильное доказательство, что модель расслышала дефект, а не
//     дефект трека как такового.
//
// КОНТРОЛЬ (чистый трек). Отдельно считаем ложные срабатывания: на чистом
// треке модель не должна жаловаться на то, чего нет. Без контроля
// «точность» бессмысленна.
//
// РЕШЕНИЕ ПО РЕЗУЛЬТАТУ.
//   • точность ≥ 80 % — вердиктам MOSS можно доверять как подсказкам;
//   • точность < 50 %  — оценка не работает: `assess: true` из кода уходит
//     (текст модели не должен влиять на цикл рефайна);
//   • между — данных мало, вердикт остаётся «подсказка, не подтверждение».
//
// ЗАПУСК.
//   node scripts/moss-ground-truth.mjs                      # полный прогон
//   node scripts/moss-ground-truth.mjs --render-id b0-07    # другой трек
//   node scripts/moss-ground-truth.mjs --bars 12            # короче (быстрее)
//   node scripts/moss-ground-truth.mjs --dry                # без MOSS: только сборка
//
// Результат: docs/evidence/moss/ground-truth.json (в репозитории),
// варианты звука: .scratch/moss-ground-truth/ (не коммитятся).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileTrackSpec } from '../server/music/compiler/index.js';
import { createRenderWorker } from '../server/deepdive/render/render-worker.mjs';
import { decodeWav, encodeWav } from '../src/core/wav.js';
import { measureBands } from '../src/audio/dsp/bands.js';
import { mossAnalyzeBytes } from '../server/deepdive/moss/client.js';
import { normalizeAssessment, MUSIC_ANALYSIS_PROMPT } from '../server/deepdive/moss/assessment.js';
import { DEFECT_CATALOG, judgeIssues, limitPeakWithFactor, measureDefect, scaleChannels } from './moss-defects.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CORPUS_FILE = path.join(ROOT, 'corpus', 'baseline0', 'renders.json');
const OUT_DIR = path.join(ROOT, '.scratch', 'moss-ground-truth');
const OUT_FILE = path.join(ROOT, 'docs', 'evidence', 'moss', 'ground-truth.json');

/** Разбор аргументов: --key value. */
function parseArgs(argv) {
  const args = { renderId: null, bars: 12, dry: false, baseUrl: process.env.MOSS_URL || 'http://127.0.0.1:8011' };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--render-id') { args.renderId = argv[i + 1]; i += 1; }
    else if (token === '--bars') { args.bars = Number(argv[i + 1]) || args.bars; i += 1; }
    else if (token === '--dry') { args.dry = true; }
    else if (token === '--url') { args.baseUrl = argv[i + 1]; i += 1; }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

/** Трек корпуса: успешный рендер проекта (valid, без ошибок линтера). */
async function pickCorpusRender() {
  const raw = JSON.parse(await readFile(CORPUS_FILE, 'utf8'));
  const renders = raw.renders || [];
  const usable = renders.filter((item) => item.valid && (item.lintErrors ?? 0) === 0);
  if (!usable.length) throw new Error('В corpus/baseline0 нет пригодных треков');
  const chosen = args.renderId
    ? usable.find((item) => item.id === args.renderId)
    : usable[0];
  if (!chosen) throw new Error(`Трек ${args.renderId} не найден в корпусе`);
  return chosen;
}

/**
 * Рендер исходного трека настоящим движком (тот же, что в студии).
 * @param {object} render запись корпуса
 * @param {number} bars сколько тактов рендерить
 */
async function renderSource(render, bars) {
  const worker = await createRenderWorker();
  try {
    const result = await worker.render({
      code: render.code,
      fromCycle: 0,
      toCycle: bars,
      cps: render.bpm / 240,
      wantWav: true,
      wantEvents: false,
    });
    const wav = decodeWav(result.wav);
    return {
      channels: wav.channels.map((channel) => Float64Array.from(channel)),
      sampleRate: wav.sampleRate,
      fingerprint: result.fingerprint ?? null,
    };
  } finally {
    await worker.close();
  }
}

/** Запись WAV в .scratch — чтобы варианты можно было послушать и переиспользовать. */
async function saveWav(name, channels, sampleRate) {
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(path.join(OUT_DIR, name), Buffer.from(encodeWav(channels, sampleRate)));
}

/** Ответ модели по треку: нормализованная оценка + сырые жалобы. */
async function askMoss(channels, sampleRate, baseUrl) {
  const wav = Buffer.from(encodeWav(channels, sampleRate));
  const started = Date.now();
  const result = await mossAnalyzeBytes(wav, {
    prompt: MUSIC_ANALYSIS_PROMPT,
    maxNewTokens: 256,
    baseUrl,
    timeoutMs: 180000,
  });
  const assessment = normalizeAssessment(result, { role: 'ground-truth', format: 'json' });
  return {
    elapsed_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    available: Boolean(assessment.available),
    code: assessment.code ?? null,
    reason: assessment.reason ?? null,
    mix_issues: assessment.semantic?.mix_issues ?? [],
    text: assessment.text ?? '',
    metrics: assessment.metrics ?? {},
  };
}

const render = await pickCorpusRender();
console.log(`Исходник: ${render.id} (${render.genre}, ${render.bpm} BPM, score ${render.score}), ${args.bars} тактов`);

const source = await renderSource(render, args.bars);
const { channels: baseChannels, sampleRate } = source;
console.log(`Рендер: ${(baseChannels[0].length / sampleRate).toFixed(1)} с, ${baseChannels.length} канала, ${sampleRate} Гц`);

const baseBands = measureBands(baseChannels, sampleRate);
await saveWav('source-clean.wav', baseChannels, sampleRate);

// 1. Контроль: чистый трек. На нём модель не должна жаловаться на дефекты.
console.log('\n[1/6] Контроль (чистый трек)…');
const control = args.dry
  ? { available: false, mix_issues: [], text: '', elapsed_s: 0, reason: 'dry-режим: MOSS не вызывалась' }
  : await askMoss(baseChannels, sampleRate, args.baseUrl);
const controlIssues = new Set(control.mix_issues);
console.log(`   жалобы: ${control.mix_issues.length ? control.mix_issues.join(' | ') : 'нет'}`);

// 2. Дефектные варианты.
const cases = [];
for (const defect of DEFECT_CATALOG) {
  const rawVariant = defect.apply(baseChannels, sampleRate);
  // Запас по пику — кроме самого перегруза: клиппинг там и есть дефект.
  // Исходник для сравнения приглушается на ТОТ ЖЕ коэффициент: иначе в
  // измерение попала бы разница уровней, а не форма спектра.
  const limited = defect.measure === 'clipping'
    ? { channels: rawVariant, factor: 1 }
    : limitPeakWithFactor(rawVariant);
  const variant = limited.channels;
  const measureBase = scaleChannels(baseChannels, limited.factor);
  const measured = measureDefect(measureBase, variant, sampleRate, defect);
  await saveWav(`defect-${defect.id}.wav`, variant, sampleRate);
  cases.push({ defect, variant, measured });
  const deltaText = Object.entries(measured.band_delta_db)
    .map(([id, value]) => `${id} ${value > 0 ? '+' : ''}${value} дБ`)
    .join(', ');
  console.log(`   ${defect.id}: ${measured.measured ? 'дефект измерен' : `БРАК (${measured.reason})`} · ${deltaText}`);
}

// 3. Спросить модель про каждый вариант.
const results = [];
for (const item of cases) {
  console.log(`\n[2..] MOSS: ${item.defect.id} — ${item.defect.title}`);
  const answer = args.dry
    ? { available: false, mix_issues: [], text: '', elapsed_s: 0, reason: 'dry-режим' }
    : await askMoss(item.variant, sampleRate, args.baseUrl);
  const verdict = judgeIssues(answer.mix_issues, item.defect, controlIssues);
  results.push({
    id: item.defect.id,
    title: item.defect.title,
    defect_measured: item.measured.measured,
    measurement: item.measured,
    answer,
    verdict,
  });
  console.log(`   жалобы: ${answer.mix_issues.length ? answer.mix_issues.join(' | ') : 'нет'}`);
  console.log(`   строго: ${verdict.strict ? 'ПОПАЛ' : 'мимо'} · широко: ${verdict.broad ? 'ПОПАЛ' : 'мимо'} · новое: ${verdict.novel ? 'да' : 'нет'}`);
}

// 4. Счёт.
const valid = results.filter((item) => item.defect_measured);
const strictHits = valid.filter((item) => item.verdict.strict).length;
const broadHits = valid.filter((item) => item.verdict.broad).length;
const novelHits = valid.filter((item) => item.verdict.novel).length;
const strictRate = valid.length ? strictHits / valid.length : 0;
const broadRate = valid.length ? broadHits / valid.length : 0;

// Ложные срабатывания на контроле: модель жалуется на то, чего нет.
const falsePositives = Object.entries(
  DEFECT_CATALOG.reduce((acc, defect) => {
    const hits = control.mix_issues.filter((text) => defect.expect.test(String(text)));
    if (hits.length) acc[defect.id] = hits.map((text) => String(text).slice(0, 160));
    return acc;
  }, {}),
);

let verdict;
if (args.dry) verdict = 'нет данных: dry-режим, MOSS не вызывалась';
else if (!valid.length) verdict = 'нет данных: дефекты не измерились';
else if (strictRate >= 0.8) verdict = 'доверять: вердикты MOSS пригодны как подсказки';
else if (strictRate < 0.5) verdict = 'удалить: assess: true из кода (оценка — шум)';
else verdict = 'подсказка, не подтверждение: данных мало';

const report = {
  generated_by: 'scripts/moss-ground-truth.mjs',
  source: {
    corpus_id: render.id,
    genre: render.genre,
    bpm: render.bpm,
    bars: args.bars,
    duration_s: Number((baseChannels[0].length / sampleRate).toFixed(2)),
    sample_rate: sampleRate,
    channels: baseChannels.length,
    render_fingerprint: source.fingerprint ?? null,
  },
  prompt: MUSIC_ANALYSIS_PROMPT,
  service: { url: args.baseUrl, dry: args.dry },
  control: {
    mix_issues: control.mix_issues,
    elapsed_s: control.elapsed_s,
    available: control.available,
    false_positives: falsePositives,
  },
  cases: results.map((item) => ({
    id: item.id,
    title: item.title,
    defect_measured: item.defect_measured,
    measurement: item.measurement,
    mix_issues: item.answer.mix_issues,
    elapsed_s: item.answer.elapsed_s,
    available: item.answer.available,
    code: item.answer.code ?? null,
    reason: item.answer.reason ?? null,
    verdict: item.verdict,
    text: item.answer.text,
  })),
  metrics: {
    cases_total: results.length,
    cases_measured: valid.length,
    strict_hits: strictHits,
    broad_hits: broadHits,
    novel_hits: novelHits,
    strict_accuracy: Number(strictRate.toFixed(3)),
    broad_accuracy: Number(broadRate.toFixed(3)),
    novelty_accuracy: valid.length ? Number((novelHits / valid.length).toFixed(3)) : 0,
    control_false_positives: Object.keys(falsePositives).length,
  },
  verdict,
  decision_rule: {
    trust: 'строгая точность ≥ 0.8 — вердиктам можно доверять как подсказкам',
    remove: 'строгая точность < 0.5 — assess: true удаляется из кода',
    otherwise: 'между 0.5 и 0.8 — подсказка без права подтверждать операции',
  },
};

await mkdir(path.dirname(OUT_FILE), { recursive: true });
await writeFile(OUT_FILE, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log('\n────────── ИТОГ ──────────');
console.log(`Кейсов: ${results.length}, измеримых: ${valid.length}`);
console.log(`Строгая точность: ${(strictRate * 100).toFixed(0)} % (${strictHits}/${valid.length})`);
console.log(`Широкая точность: ${(broadRate * 100).toFixed(0)} %`);
console.log(`Новизна (жалобы нет в контроле): ${valid.length ? ((novelHits / valid.length) * 100).toFixed(0) : 0} %`);
console.log(`Ложных срабатываний на контроле: ${Object.keys(falsePositives).length}`);
console.log(`Вердикт: ${verdict}`);
console.log(`Отчёт: ${path.relative(ROOT, OUT_FILE)}`);
