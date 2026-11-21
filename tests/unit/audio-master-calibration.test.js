// Калибровка мастер-пресетов: регресс на потерю громкости (D-174, E-055).
//
// ЧТО ЛОВИТ ТЕСТ. До D-174 glue-компрессор мастера стоял на порогах −18…−24 дБ,
// а реальные пики треков близки к 0 dBFS. Компрессор срезал на пиках 11…14 дБ
// и съедал 4.8…10.1 дБ громкости: трек, собранный в коридоре приёмки, после
// мастера выпадал из него (LUFS-I −18.9…−22.6 при коридоре [−16, −12]).
// Тест проверяет главное свойство пресетов: мастер не должен ронять громкость
// трека и не должен выводить его из коридора приёмки.
//
// ФИКСТУРА. Настоящий фрагмент отрендеренного трека (8 с «trap»,
// tests/fixtures/audio/master-reference-trap.wav): LUFS-I −13.25, true peak
// +0.05 dBTP, crest 15.29 дБ. Синтетический сигнал для этого не годится —
// он сжимает другие числа (глубина гейта другая), и проверка получилась бы
// проверкой другого трека.
//
// ГРАНИЦА ФИКСТУРЫ. Это окно с самыми высокими пиками, а не весь трек:
// в коротком окне гейтирование даёт громкость на ~0.3 дБ выше, чем у
// полного рендера, и компрессор в нём работает сильнее. Поэтому здесь
// проверяется калибровочный коридор ПОТЕРИ (1–3.5 дБ) и потолок true peak,
// а абсолютный коридор приёмки проверяется на полном треке пробником
// (E-055) и приёмкой агента (`npm run probe:acceptance`).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vitest';

import { MASTER_PRESETS } from '../../src/audio/master-presets.js';
import { MasterChain } from '../../src/audio/dsp/master.js';
import { decodeWav } from '../../src/core/wav.js';
import { measureLoudness, measureCrestDb } from '../../src/audio/dsp/loudness.js';
import { measureTruePeak } from '../../src/audio/dsp/truepeak.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, '..', 'fixtures', 'audio', 'master-reference-trap.wav');

/** Один и тот же сигнал на все пресеты: мастер — чистая функция входа. */
function referenceSignal() {
  const decoded = decodeWav(new Uint8Array(readFileSync(FIXTURE)));
  return { channels: decoded.channels, sampleRate: decoded.sampleRate };
}

/**
 * Прогоняет пресет по эталонному сигналу и считает потерю громкости.
 *
 * @param {object} preset
 * @returns {object} метрики до и после мастера
 */
function measurePreset(preset) {
  const { channels, sampleRate } = referenceSignal();
  const rawLufs = measureLoudness(channels, sampleRate).lufsI;
  const chain = new MasterChain(sampleRate, preset.params);
  const [outL, outR] = chain.process(
    Float32Array.from(channels[0]),
    Float32Array.from(channels[1]),
  );
  const out = [outL, outR];
  const masteredLufs = measureLoudness(out, sampleRate).lufsI;
  return {
    rawLufs,
    rawCrest: measureCrestDb(channels),
    masteredLufs,
    masteredCrest: measureCrestDb(out),
    truePeakDbtp: measureTruePeak(out, sampleRate).truePeakDb,
    lossDb: rawLufs - masteredLufs,
  };
}

describe('калибровка пресетов мастера по замеру (D-174, E-055)', () => {
  it('фикстура — настоящий фрагмент трека (LUFS-I −13.25, true peak +0.05, crest 15.29)', () => {
    const { channels, sampleRate } = referenceSignal();
    const crest = measureCrestDb(channels);
    const lufs = measureLoudness(channels, sampleRate).lufsI;
    const truePeak = measureTruePeak(channels, sampleRate).truePeakDb;
    expect(lufs).toBeCloseTo(-13.25, 1);
    expect(truePeak).toBeCloseTo(0.05, 1);
    expect(crest).toBeCloseTo(15.29, 1);
  });

  it('ни один пресет не роняет громкость трека больше чем на 3.5 дБ', () => {
    for (const preset of Object.values(MASTER_PRESETS)) {
      const measured = measurePreset(preset);
      expect(
        measured.lossDb,
        `пресет «${preset.id}» теряет ${measured.lossDb.toFixed(2)} дБ громкости`,
      ).toBeLessThanOrEqual(3.5);
    }
  });

  it('калибровочный коридор потери: 1–3.5 дБ на всех пресетах', () => {
    for (const preset of Object.values(MASTER_PRESETS)) {
      const measured = measurePreset(preset);
      expect(
        measured.lossDb,
        `пресет «${preset.id}»: потеря ${measured.lossDb.toFixed(2)} дБ вне коридора 1–3.5`,
      ).toBeGreaterThanOrEqual(1);
    }
  });

  it('true peak после мастера не превышает потолок приёмки', () => {
    for (const preset of Object.values(MASTER_PRESETS)) {
      const measured = measurePreset(preset);
      expect(
        measured.truePeakDbtp,
        `пресет «${preset.id}»: true peak ${measured.truePeakDbtp.toFixed(2)} dBTP выше потолка`,
      ).toBeLessThanOrEqual(-1);
    }
  });
});
