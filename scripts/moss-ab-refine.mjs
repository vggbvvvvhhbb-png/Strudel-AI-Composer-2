// A/B тест цикла самоулучшения: без оценки звука и с оценкой MOSS-Audio.
//
// ЗАЧЕМ. Интеграция MOSS оценивается не «модель отвечает», а измеримым
// вопросом: УСКОРЯЕТ ли словесная оценка сходимость цикла и находит ли
// правку, которой цикл без неё не видит. Поэтому здесь два прогона на
// ОДНИХ И ТЕХ ЖЕ треках, с одним и тем же планом-«пациентом», и сравнение
// по числам.
//
// МЕТОДИКА.
//   • Оригинал — тот же движок, что и в студии (headless Chromium + Strudel).
//   • План-«пациент» — намеренно испорченная копия оригинала: бас громче
//     (мутный низ), пад срезан (тусклый верх). Разница с оригиналом
//     измерима, и циклу есть что чинить.
//   • Правда по темпу и нотам — из спеки оригинала (он же отрендерен из
//     неё), темп независимо подтверждён librosa в E-056.
//   • Арм A: assess выключен (цикл видит только измерения).
//     Арм B: assess включён (в payload есть словесная оценка MOSS).
//   • Сравнение: число итераций, общая оценка, применённые операции,
//     LUFS/true peak лучшего кандидата.
//
// ЗАПУСК.
//   node scripts/moss-ab-refine.mjs --iterations 2 --out docs/evidence/moss/ab-refine.json

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileTrackSpec } from '../server/music/compiler/index.js';
import { createRenderWorker } from '../server/deepdive/render/render-worker.mjs';
import { decodeWav } from '../src/core/wav.js';
import { measureLoudness } from '../src/audio/dsp/loudness.js';
import { measureTruePeak } from '../src/audio/dsp/truepeak.js';
import { refineTwin, createWorkerRenderer } from '../server/deepdive/refine.js';
import { compareTwin } from '../server/deepdive/compare.js';
import { noteNameToMidi } from '../server/deepdive/transpiler.js';
import { guardedAssess } from '../server/deepdive/moss/service.js';
import { MUSIC_ANALYSIS_PROMPT } from '../server/deepdive/moss/assessment.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const BARS = 8;
const TEMPOS = [92, 120, 140];

/** Спека оригинала стенда (та же, что в scripts/build-moss-bench.mjs). */
function referenceSpec(bpm) {
  const section = (name, energy) => ({ name, cycles: 8, energy, harmony: 'Cmin' });
  const kickGroups = [{ sample: 'bd', steps: [0, 4, 8, 12], gain: 0.95 }];
  const hatGroups = [{ sample: 'hh', steps: [2, 6, 10, 14], gain: 0.4 }];
  return {
    meta: { style: 'trap', bpm, key: 'Cmin', schemaVersion: '0.1' },
    structure: { sections: [section('intro', 0.4), section('verse', 0.7)] },
    parts: {
      roles: {
        kick: {
          activeIn: ['intro', 'verse'],
          pattern: 'bd',
          sound: 's',
          sections: { intro: { groups: kickGroups }, verse: { groups: kickGroups } },
        },
        hats: {
          activeIn: ['intro', 'verse'],
          pattern: 'hh',
          sound: 's',
          sections: { intro: { groups: hatGroups }, verse: { groups: hatGroups } },
        },
        bass: {
          activeIn: ['intro', 'verse'],
          pattern: 'c2 ~ c2 ~',
          sound: 'sine',
          transpose: 0,
          sections: { intro: { pattern: 'c2 ~ c2 ~' }, verse: { pattern: 'c2 ~ c2 ~' } },
        },
        pad: {
          activeIn: ['intro', 'verse'],
          pattern: 'c3 ~ eb3 ~ g3 ~ bb3 ~',
          sound: 'sawtooth',
          transpose: 0,
          sections: { intro: { pattern: 'c3 ~ eb3 ~ g3 ~ bb3 ~' }, verse: { pattern: 'c3 ~ eb3 ~ g3 ~ bb3 ~' } },
        },
      },
    },
    reasoning: 'A/B: оригинал стенда',
  };
}

/**
 * План-«пациент»: намеренно испорченная копия оригинала.
 * Дефекты подобраны так, чтобы их ВИДЕЛИ ИЗМЕРЕНИЯ (иначе циклу нечего
 * чинить, и A/B ничего не покажет):
 *   • хэтов нет — просядет ритм-слой (f1), и шаги можно вернуть, потому
 *     что они измерены в оригинале;
 *   • бочка тихая — просядет баланс слоёв;
 *   • бас громче — «мутный низ»: это проблема, которую без словесной
 *     оценки не видно, но видно по спектру;
 *   • пад срезан — «тусклый верх».
 */
function patientSpec(bpm) {
  const spec = referenceSpec(bpm);
  spec.reasoning = 'A/B: испорченный двойник';
  // Хэты почти не слышны: детектор атак их не находит → просядет ритм-слой
  // (f1). Шаги при этом те же, что измерены, — «измеренный» набор не
  // загрязняется, и цикл может вернуть громкость хэтов.
  for (const section of Object.values(spec.parts.roles.hats.sections)) {
    for (const group of section.groups) group.gain = 0.05;
  }
  for (const section of Object.values(spec.parts.roles.kick.sections)) {
    for (const group of section.groups) group.gain = 0.3;
  }
  spec.parts.roles.bass.effects = [{ name: 'gain', params: [1.8] }];
  spec.parts.roles.pad.effects = [{ name: 'lpf', params: [700] }];
  return spec;
}

/**
 * Ноты баса из плана двойника — в том же виде, что и питч-трек оригинала
 * ({time_s, midi}), иначе сравнение нот не найдёт совпадений.
 * Компилятор сдвигает бас на −24 октавы, поэтому из ноты плана вычитается 24.
 */
function candidateBassNotes(plan) {
  const pattern = plan?.parts?.roles?.bass?.pattern ?? '';
  const tokens = pattern.split(/\s+/).filter((token) => token && token !== '~');
  const barSec = 240 / (Number(plan?.meta?.bpm) || 120);
  const stepSec = barSec / Math.max(1, tokens.length);
  return tokens
    .map((token, index) => {
      const midi = noteNameToMidi(String(token).replace(/\*\d+$/, ''));
      if (!Number.isFinite(midi)) return null;
      return { time_s: index * stepSec, midi: midi - 24, duration_s: stepSec };
    })
    .filter(Boolean);
}

/** Нота баса оригинала (питч-трек): план «c2» сдвинут компилятором на −24. */
const REFERENCE_BASS_NOTES = [{ time_s: 0, midi: 12, duration_s: 0.5 }];

/** Рендер спеки в аудио (тот же движок, что в студии). */
async function renderSpec(worker, spec, { fromCycle = 0, toCycle = BARS, cps }) {
  const code = compileTrackSpec(spec);
  const result = await worker.render({
    code,
    fromCycle,
    toCycle,
    cps,
    wantWav: true,
    wantEvents: false,
  });
  const audio = decodeWav(result.wav);
  return { channels: audio.channels, sampleRate: audio.sampleRate };
}

/** Слои оригинала: микс плюс слои по ролям (как у двойника). */
const LAYER_ROLES = {
  drums: ['kick', 'snare', 'hats', 'perc', 'fx'],
  bass: ['bass', 'sub'],
  other: ['chords', 'pad', 'lead', 'arp', 'texture'],
};

async function renderLayers(worker, spec, opts) {
  const layers = { mix: await renderSpec(worker, spec, opts) };
  for (const [layer, roles] of Object.entries(LAYER_ROLES)) {
    const present = roles.filter((role) => spec?.parts?.roles?.[role]);
    if (!present.length) continue;
    const subset = {
      ...spec,
      parts: { roles: Object.fromEntries(present.map((role) => [role, spec.parts.roles[role]])) },
    };
    // eslint-disable-next-line no-await-in-loop
    layers[layer] = await renderSpec(worker, subset, opts);
  }
  return layers;
}

/** Правда по измерениям: из спеки оригинала (он же отрендерен из неё). */
function truthMeasurements(bpm) {
  const barSec = 240 / bpm;
  const stepSec = barSec / 16;
  const kickSteps = [0, 4, 8, 12];
  const hatSteps = [2, 6, 10, 14];
  const hits = [
    ...kickSteps.map((step) => ({ gm: 36, time_s: step * stepSec })),
    ...hatSteps.map((step) => ({ gm: 42, time_s: step * stepSec })),
  ];
  return {
    tempo: { bpm, confidence: 0.99, candidates: [] },
    key: { tonic: 'C', mode: 'minor', confidence: 0.9 },
    stem_descriptors: {
      drums: {
        onsets: {
          grid: { step: '1/16' },
          count: hits.length,
          swing: 0.5,
          hits,
        },
      },
      // Нота баса оригинала: midi 12 + компенсация 24 октавы компилятора = c2.
      bass: { pitch: { notes: [{ midi: 12, confidence: 0.9 }] } },
      other: { chords: [] },
    },
  };
}

/** Громкость и пик лучшего кандидата — числа, а не ощущения. */
function measureQuality(audio) {
  if (!audio?.channels?.length) return null;
  const loudness = measureLoudness(audio.channels, audio.sampleRate);
  const peak = measureTruePeak(audio.channels, audio.sampleRate);
  return {
    lufs_i: loudness.lufsI === null ? null : Number(loudness.lufsI.toFixed(2)),
    true_peak_dbtp: Number(peak.truePeakDb.toFixed(2)),
  };
}

async function runArm({ name, reference, referenceLayers, patientPlan, patientCode, measurements, iterations, render, assess }) {
  const baselineCandidate = await render({ code: patientCode, spec: patientPlan, iteration: 0 });
  const baselineMetrics = compareTwin({
    reference: referenceLayers,
    candidate: baselineCandidate,
    referenceBassNotes: REFERENCE_BASS_NOTES,
    candidateBassNotes: candidateBassNotes(patientPlan),
    iterationLabel: 'baseline',
    iteration: 0,
  });

  const started = Date.now();
  const result = await refineTwin({
    plan: patientPlan,
    code: patientCode,
    metrics: baselineMetrics,
    measurements,
    stem_descriptors: measurements.stem_descriptors,
    options: {
      iterations,
      render,
      reference: referenceLayers,
      baselineAudio: { channels: baselineCandidate.mix.channels, sampleRate: baselineCandidate.mix.sampleRate },
      referenceBassNotes: REFERENCE_BASS_NOTES,
      candidateBassNotes: (plan) => candidateBassNotes(plan),
      assess,
    },
  });

  const applied = [];
  for (const entry of result.iterations) {
    for (const change of entry.changes ?? []) applied.push(change);
  }
  const issues = [];
  for (const entry of result.iterations) {
    const semantic = entry.assessment?.text ?? '';
    if (semantic) issues.push(semantic);
  }

  // Качество лучшего кандидата: рендерим лучший план и меряем.
  let quality = null;
  try {
    const bestAudio = await render({ code: result.best.code, spec: result.best.plan, iteration: 99 });
    quality = measureQuality(bestAudio.mix);
  } catch (err) {
    quality = { error: err?.message || String(err) };
  }

  return {
    arm: name,
    duration_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    baseline_overall: baselineMetrics.overall,
    baseline_layers: baselineMetrics.layers,
    best_layers: result.best.metrics?.layers ?? null,
    best_overall: result.best.overall,
    delta_overall: Number((result.best.overall - baselineMetrics.overall).toFixed(4)),
    iterations_done: result.iterations.length - 1,
    iterations_ok: result.iterations.filter((entry) => entry.status === 'ok').length,
    stop_reason: result.stopReason,
    stop_detail: result.stopReasonDetail,
    applied,
    quality,
    issues_seen: issues.length,
    log: result.log,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const getArg = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? Number(args[index + 1]) : fallback;
  };
  const iterations = getArg('iterations', 2);
  const outIndex = args.indexOf('--out');
  const outFile = outIndex >= 0 ? args[outIndex + 1] : 'docs/evidence/moss/ab-refine.json';
  const temposIndex = args.indexOf('--tempos');
  const tempos = temposIndex >= 0
    ? String(args[temposIndex + 1]).split(',').map((value) => Number(value.trim())).filter(Number.isFinite)
    : TEMPOS;

  const worker = await createRenderWorker();
  const render = createWorkerRenderer(worker, { fromCycle: 0, toCycle: BARS });
  const tracks = [];

  try {
    for (const bpm of tempos) {
      const opts = { fromCycle: 0, toCycle: BARS, cps: bpm / 240 };
      const spec = referenceSpec(bpm);
      const patient = patientSpec(bpm);
      const referenceLayers = await renderLayers(worker, spec, opts);
      const patientPlan = patient;
      const patientCode = compileTrackSpec(patientPlan);
      const measurements = truthMeasurements(bpm);

      console.log(`\n=== трек ${bpm} BPM ===`);
      const armA = await runArm({
        name: 'без оценки звука',
        reference: referenceLayers.mix,
        referenceLayers,
        patientPlan,
        patientCode,
        measurements,
        iterations,
        render,
        assess: null,
      });
      console.log(`  A: итераций ${armA.iterations_done}, оценка ${armA.baseline_overall} → ${armA.best_overall}, стоп: ${armA.stop_reason}`);
      const armB = await runArm({
        name: 'с оценкой звука (MOSS)',
        reference: referenceLayers.mix,
        referenceLayers,
        patientPlan,
        patientCode,
        measurements,
        iterations,
        render,
        assess: (audio, { role, maxNewTokens } = {}) => guardedAssess(audio, {
          role,
          prompt: MUSIC_ANALYSIS_PROMPT,
          maxNewTokens: maxNewTokens ?? 256,
          format: 'json',
        }),
      });
      console.log(`  B: итераций ${armB.iterations_done}, оценка ${armB.baseline_overall} → ${armB.best_overall}, стоп: ${armB.stop_reason}`);
      tracks.push({ bpm, arm_a: armA, arm_b: armB });
    }
  } finally {
    await worker.close();
  }

  const table = tracks.map((track) => ({
    трек: `${track.bpm} BPM`,
    'итерации (без MOSS)': track.arm_a.iterations_done,
    'итерации (с MOSS)': track.arm_b.iterations_done,
    'оценка (без MOSS)': track.arm_a.best_overall,
    'оценка (с MOSS)': track.arm_b.best_overall,
    'LUFS (без MOSS)': track.arm_a.quality?.lufs_i ?? null,
    'LUFS (с MOSS)': track.arm_b.quality?.lufs_i ?? null,
    'TP (без MOSS)': track.arm_a.quality?.true_peak_dbtp ?? null,
    'TP (с MOSS)': track.arm_b.quality?.true_peak_dbtp ?? null,
    вывод: track.arm_b.best_overall > track.arm_a.best_overall
      ? 'оценка звука дала лучший результат'
      : (track.arm_b.best_overall === track.arm_a.best_overall ? 'разницы нет' : 'оценка звука не помогла'),
  }));

  const report = {
    generated_at: new Date().toISOString(),
    what: 'A/B цикла самоулучшения: assess выключен против assess с MOSS-Audio',
    engine: 'headless Chromium + Strudel (тот же движок, что в студии)',
    method: {
      bars: BARS,
      iterations,
      reference: 'оригинал стенда, отрендеренный тем же движком',
      patient: 'испорченный двойник: хэты ×0.05, бочка ×0.3, бас ×1.8, пад lpf 700 Гц',
      truth: 'темп и ноты из спеки оригинала (подтверждено librosa в E-056)',
    },
    table,
    tracks,
  };

  const target = path.resolve(ROOT, outFile);
  if (!existsSync(path.dirname(target))) mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('\nТрек | итерации (без MOSS) | итерации (с MOSS) | оценка (без MOSS) | оценка (с MOSS) | LUFS (без/с) | вывод');
  for (const row of table) {
    console.log([
      row['трек'],
      row['итерации (без MOSS)'],
      row['итерации (с MOSS)'],
      row['оценка (без MOSS)'],
      row['оценка (с MOSS)'],
      `${row['LUFS (без MOSS)']}/${row['LUFS (с MOSS)']}`,
      row['вывод'],
    ].join(' | '));
  }
  console.log(`\nОтчёт: ${path.relative(ROOT, target)}`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
