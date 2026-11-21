#!/usr/bin/env node
// Фикстура для регресса мастер-пресетов: настоящий фрагмент отрендеренного
// трека (D-174, E-055).
//
// ЗАЧЕМ. Регресс «мастер не съедает громкость» должен мерить настоящий
// материал: синтетический сигнал другой по глубине гейта и сжимает другие
// числа (измерено: на синтетике потеря 3.8 дБ против 1.3–2.4 дБ на рендере).
// Фикстура — вырезка из опорного трека калибровки, поэтому тест в CI считает
// то же, что считал пробник.
//
// ИСТОЧНИК. `npm run probe:presets` рендерит опорные треки и кладёт WAV в
// node_modules/.cache/strudel/master-presets-ref/. Этот скрипт вырезает из
// них фрагмент и кладёт рядом с остальными фикстурами.
//
// ЗАПУСК:
//   npm run probe:presets        # если кэша рендера нет
//   node scripts/make-master-fixture.mjs

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { decodeWav, encodeWav } from '../src/core/wav.js';
import { measureLoudness, measureCrestDb } from '../src/audio/dsp/loudness.js';
import { measureTruePeak } from '../src/audio/dsp/truepeak.js';

const REF_DIR = path.join('node_modules', '.cache', 'strudel', 'master-presets-ref');
const OUT_DIR = path.join('tests', 'fixtures', 'audio');
/** Что вырезаем: опорный трек trap (13 дорожек, 140 BPM). */
const SOURCE = 'ref-0.wav';
const LENGTH_S = 8;

/**
 * Окно с самыми высокими пиками: мастер-компрессор работает по пикам, и без
 * них в фикстуре регресс нечего проверять.
 *
 * @param {Float64Array[]} channels
 * @param {number} sampleRate
 * @returns {number} смещение окна в отсчётах
 */
function loudestWindow(channels, sampleRate) {
  const length = Math.round(LENGTH_S * sampleRate);
  const hop = Math.round(sampleRate / 2);
  let bestStart = 0;
  let bestPeak = -Infinity;
  for (let start = 0; start + length <= channels[0].length; start += hop) {
    let peak = 0;
    for (let i = start; i < start + length; i += 1) {
      peak = Math.max(peak, Math.abs(channels[0][i]), Math.abs(channels[1][i]));
    }
    if (peak > bestPeak) {
      bestPeak = peak;
      bestStart = start;
    }
  }
  return bestStart;
}

if (!existsSync(path.join(REF_DIR, SOURCE))) {
  console.error(`Нет кэша рендера: ${path.join(REF_DIR, SOURCE)}`);
  console.error('Сначала отрендери опорные треки: npm run probe:presets');
  process.exit(1);
}

const bytes = readFileSync(path.join(REF_DIR, SOURCE));
const sourceSha1 = createHash('sha1').update(bytes).digest('hex');
const decoded = decodeWav(new Uint8Array(bytes));
const start = loudestWindow(decoded.channels, decoded.sampleRate);
const end = Math.min(decoded.channels[0].length, start + Math.round(LENGTH_S * decoded.sampleRate));
const slice = decoded.channels.map((channel) => channel.slice(start, end));

const lufs = measureLoudness(slice, decoded.sampleRate).lufsI;
const truePeak = measureTruePeak(slice, decoded.sampleRate).truePeakDb;
const crest = measureCrestDb(slice);

mkdirSync(OUT_DIR, { recursive: true });
const outPath = path.join(OUT_DIR, 'master-reference-trap.wav');
const wav = Buffer.from(encodeWav(slice, decoded.sampleRate));
writeFileSync(outPath, wav);

console.log(`Фикстура: ${outPath}`);
console.log(`  источник: ${SOURCE}, sha1 ${sourceSha1}`);
console.log(`  фрагмент: ${(start / decoded.sampleRate).toFixed(2)}…${(end / decoded.sampleRate).toFixed(2)} с, ${decoded.sampleRate} Гц, ${slice[0].length} отсчётов`);
console.log(`  метрики: LUFS-I ${lufs.toFixed(2)}, true peak ${truePeak.toFixed(2)} dBTP, crest ${crest.toFixed(2)} дБ`);
console.log(`  sha1 фикстуры: ${createHash('sha1').update(wav).digest('hex')}`);
