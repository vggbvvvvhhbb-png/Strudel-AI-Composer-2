#!/usr/bin/env node
// Стенд для оценки качества аудио-модели: треки с ИЗВЕСТНОЙ правдой.
//
// ЗАЧЕМ. Чтобы сравнивать качество двух конфигураций модели (4-бит, 8-бит,
// bf16), нужны входы, у которых темп и лад известны ТОЧНО, а не «на глаз».
// Стенд собирает такие треки НАСТОЯЩИМ компилятором проекта: спека → код →
// WAV тем же движком, что в студии.
//
// ПОЧЕМУ НЕ ДЕМО. Первая версия стенда брала demo/preview.js — и оказалась
// плохим измерителем: в демо нет ударных, ритм слышен только по смене нот,
// и независимый детектор (librosa) дал 23/30/35 BPM вместо 92/120/140 —
// то есть уловил тактовую смену, а не темп. Стенд без выраженной доли меряет
// не то. Поэтому здесь есть бочка на каждой доле и хэты на слабых долях.
//
// ЧТО ЗДЕСЬ НЕ ВЫДУМЫВАЕТСЯ.
//   • Темп — из параметров рендера: bpm в спеке и cps движка совпадают.
//   • Лад — из нот спеки: c2 (бас) и c3/eb3/g3/bb3 (пад) = C minor.
//   • Длительность — 16 тактов (минимум схемы): 27–42 с.
//
// ЗАПУСК.
//   node scripts/build-moss-bench.mjs
//   → .scratch/moss-bench/*.wav и docs/evidence/moss/truth.json
//
// WAV в .scratch не коммитятся (это десятки мегабайт): их собирает этот же
// скрипт. В репозитории лежит правда (truth.json) и код, который её производит.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileTrackSpec } from '../server/music/compiler/index.js';
import { createRenderWorker } from '../server/deepdive/render/render-worker.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(ROOT, '.scratch', 'moss-bench');
const TRUTH_FILE = path.join(ROOT, 'docs', 'evidence', 'moss', 'truth.json');

const BARS = 16;
// Темпы стенда: один и тот же musical content, три скорости.
const TEMPOS = [92, 120, 140];
// Лад стенда: ноты c2 / c3, eb3, g3, bb3 = C minor.
const KEY = 'C minor';
const KEY_ALIASES = ['C minor', 'Cmin'];

/**
 * Спека стенда. Ударные — сеткой (шаги + динамика), тональные — нотами.
 * Транспозиция баса и пада выключена (transpose: 0): иначе роль сама сдвинет
 * ноты на октаву и «правда» по ладу перестанет совпадать с тем, что слышно.
 */
function specFor(bpm) {
  const section = (name, energy) => ({
    name,
    cycles: 8,
    energy,
    harmony: 'Cmin',
  });
  const kickGroups = [{ sample: 'bd', steps: [0, 4, 8, 12], gain: 0.95 }];
  const hatGroups = [{ sample: 'hh', steps: [2, 6, 10, 14], gain: 0.4 }];
  return {
    meta: { style: 'trap', bpm, key: 'Cmin', schemaVersion: '0.1' },
    structure: {
      sections: [section('intro', 0.4), section('verse', 0.7)],
    },
    parts: {
      roles: {
        kick: {
          activeIn: ['intro', 'verse'],
          pattern: 'bd',
          sound: 's',
          sections: {
            intro: { groups: kickGroups },
            verse: { groups: kickGroups },
          },
        },
        hats: {
          activeIn: ['intro', 'verse'],
          pattern: 'hh',
          sound: 's',
          sections: {
            intro: { groups: hatGroups },
            verse: { groups: hatGroups },
          },
        },
        bass: {
          activeIn: ['intro', 'verse'],
          pattern: 'c2 ~ c2 ~',
          sound: 'sine',
          transpose: 0,
          sections: {
            intro: { pattern: 'c2 ~ c2 ~' },
            verse: { pattern: 'c2 ~ c2 ~' },
          },
        },
        pad: {
          activeIn: ['intro', 'verse'],
          pattern: 'c3 ~ eb3 ~ g3 ~ bb3 ~',
          sound: 'sawtooth',
          transpose: 0,
          sections: {
            intro: { pattern: 'c3 ~ eb3 ~ g3 ~ bb3 ~' },
            verse: { pattern: 'c3 ~ eb3 ~ g3 ~ bb3 ~' },
          },
        },
      },
    },
    reasoning: 'стенд оценки качества аудио-модели',
  };
}

const worker = await createRenderWorker();
const truth = {};
try {
  for (const bpm of TEMPOS) {
    const spec = specFor(bpm);
    const code = compileTrackSpec(spec);
    // Один такт = четыре доли, значит циклов в секунду = bpm / 4 / 60.
    const cps = bpm / 240;
    const result = await worker.render({
      code,
      fromCycle: 0,
      toCycle: BARS,
      cps,
      wantWav: true,
      wantEvents: false,
    });
    const name = `bench-${bpm}bpm.wav`;
    const target = path.join(OUT_DIR, name);
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(target, result.wav);
    const relative = path.relative(ROOT, target).replace(/\\/g, '/');
    truth[relative] = {
      bpm,
      key: KEY,
      key_aliases: KEY_ALIASES,
      duration_s: Number(((BARS * 4 * 60) / bpm).toFixed(2)),
      bars: BARS,
      source: 'scripts/build-moss-bench.mjs (спека → компилятор → рендер)',
      derivation: 'бас c2, пад c3/eb3/g3/bb3 = C minor; бочка на каждой доле',
      code_sha256: result.fingerprint?.code_sha256 ?? null,
    };
    console.log(`  ${name}: ${truth[relative].duration_s} с, ${bpm} BPM, ${KEY}`);
  }
} finally {
  await worker.close();
}

// Короткий клип проекта — контрольный: те же ноты и лад, но всего 4 секунды.
const preview = path.join(ROOT, 'public', 'demo', 'preview.wav');
try {
  await readFile(preview);
  truth['public/demo/preview.wav'] = {
    bpm: 120,
    key: KEY,
    key_aliases: KEY_ALIASES,
    duration_s: 4,
    bars: 2,
    source: 'public/demo/preview.wav (npm run build:demo)',
    derivation: 'исходник demo/preview.js: setCpm(120), ноты c4, eb4, g4, bb4 = C minor',
    note: 'короткий клип без ударных: на нём модель отвечает нестабильно — это часть замера',
  };
} catch {
  // Демо ещё не собрано — короткий клип просто не войдёт в замер.
}

await mkdir(path.dirname(TRUTH_FILE), { recursive: true });
await writeFile(
  TRUTH_FILE,
  `${JSON.stringify({
    generated_by: 'scripts/build-moss-bench.mjs',
    engine: 'strudel-web (headless Chromium) — тот же движок, что в студии',
    note: 'правда по темпу и ладу; модель эти данные не видит',
    files: truth,
  }, null, 2)}\n`,
  'utf8',
);

console.log(`\nПравда: ${path.relative(ROOT, TRUTH_FILE)}`);
console.log(`Треки: ${path.relative(ROOT, OUT_DIR)}`);
