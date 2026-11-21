// Операция set_part_filter: срез по частоте, подтверждённый ИЗМЕРЕНИЕМ.
//
// ЧТО ТУТ ПРОВЕРЯЕТСЯ.
//   1. Срез применяется только там, где в измеренном спектре слоя есть
//      энергия в отсекаемой полосе.
//   2. Частота среза берётся только из краёв измеренной сетки полос.
//   3. Слой без измеренных полос — операция отклоняется, а не применяется
//      «на глаз».
//
// Цикл рефайна тут не нужен: проверяется белый список операций, который
// решает, что вообще можно менять в плане.

import { describe, it, expect } from 'vitest';

import { applyOperations } from '../../server/deepdive/refine/ops.js';
import {
  FILTER_CUTOFFS,
  cutShare,
  measureLayerBands,
  validateCut,
} from '../../server/deepdive/refine/bands.js';

const SAMPLE_RATE = 48000;

/** Тон в слое: чем ниже частота, тем больше энергии в низких полосах. */
function tone(freq, seconds = 1) {
  const frames = Math.round(SAMPLE_RATE * seconds);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    out[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE);
  }
  return [out];
}

function planWithBass() {
  return {
    meta: { style: 'trap', bpm: 92, key: 'Cmin', schemaVersion: '0.1' },
    structure: { sections: [{ name: 'intro', cycles: 8, energy: 0.5, harmony: 'Cmin' }] },
    parts: {
      roles: {
        kick: {
          activeIn: ['intro'],
          pattern: 'bd',
          sound: 's',
          sections: { intro: { groups: [{ sample: 'bd', steps: [0, 4, 8, 12], gain: 0.9 }] } },
        },
        bass: {
          activeIn: ['intro'],
          pattern: 'c2 ~ c2 ~',
          sound: 'sine',
          sections: { intro: { pattern: 'c2 ~ c2 ~' } },
        },
      },
    },
    reasoning: 'тест операции среза',
  };
}

describe('измерение полос слоя', () => {
  it('низкий тон даёт энергию в низких полосах, высокий — в верхних', async () => {
    const low = await measureLayerBands({ channels: tone(40), sampleRate: SAMPLE_RATE });
    const high = await measureLayerBands({ channels: tone(6000), sampleRate: SAMPLE_RATE });

    expect(low.sub).toBeGreaterThan(low.high);
    expect(high.high).toBeGreaterThan(high.sub);
  });

  it('нет аудио — нет данных, а не ноль', async () => {
    expect(await measureLayerBands(null)).toBeNull();
    expect(await measureLayerBands({ channels: [], sampleRate: SAMPLE_RATE })).toBeNull();
  });

  it('доля энергии в отсекаемой полосе считается по измеренным уровням', async () => {
    const low = await measureLayerBands({ channels: tone(40), sampleRate: SAMPLE_RATE });
    const info = cutShare(low, 'hpf', 60);
    expect(info.bands).toEqual(['sub']);
    // Не 1.0: у полосных фильтров есть переток, часть энергии попадает в
    // соседние полосы. Важно, что основная часть — в отсекаемой.
    expect(info.share).toBeGreaterThan(0.8);
  });
});

describe('операция set_part_filter', () => {
  const ctxWith = (bands) => ({
    layerBands: bands,
    options: { gainMin: 0, gainMax: 2, bpmTolerancePct: 3, lateToleranceMs: 15 },
    measuredBpm: 92,
    measuredBassNotes: new Set(['c2']),
    measuredStepsByRole: { kick: [0, 4, 8, 12] },
    basePlan: planWithBass(),
  });

  it('срез применяется, когда в слое есть энергия в отсекаемой полосе', async () => {
    const bands = await measureLayerBands({ channels: tone(40), sampleRate: SAMPLE_RATE });
    const plan = planWithBass();
    const result = applyOperations(plan, [
      { op: 'set_part_filter', role: 'bass', filter: 'hpf', value: 60 },
    ], ctxWith({ bass: bands }));

    expect(result.applied).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
    expect(result.plan.parts.roles.bass.effects).toContainEqual({ name: 'hpf', params: [60] });
  });

  it('срез отклоняется, когда в отсекаемой полосе почти нет энергии', async () => {
    const bands = await measureLayerBands({ channels: tone(6000), sampleRate: SAMPLE_RATE });
    const plan = planWithBass();
    const result = applyOperations(plan, [
      { op: 'set_part_filter', role: 'bass', filter: 'hpf', value: 60 },
    ], ctxWith({ bass: bands }));

    expect(result.applied).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/энергии слоя/);
    expect(result.plan.parts.roles.bass.effects ?? []).toHaveLength(0);
  });

  it('частота вне измеренной сетки полос отклоняется', async () => {
    const bands = await measureLayerBands({ channels: tone(40), sampleRate: SAMPLE_RATE });
    const result = applyOperations(planWithBass(), [
      { op: 'set_part_filter', role: 'bass', filter: 'hpf', value: 45 },
    ], ctxWith({ bass: bands }));
    expect(result.applied).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/не из измеренной сетки полос/);
  });

  it('слой без измеренных полос: операция отклоняется, а не применяется', () => {
    const result = applyOperations(planWithBass(), [
      { op: 'set_part_filter', role: 'bass', filter: 'hpf', value: 60 },
    ], ctxWith({}));
    expect(result.applied).toHaveLength(0);
    expect(result.rejected[0].reason).toMatch(/нет измеренных полос/);
  });

  it('неизвестная партия и неверный тип среза отклоняются', async () => {
    const bands = await measureLayerBands({ channels: tone(40), sampleRate: SAMPLE_RATE });
    const ctx = ctxWith({ bass: bands });
    const unknownRole = applyOperations(planWithBass(), [
      { op: 'set_part_filter', role: 'lead', filter: 'hpf', value: 60 },
    ], ctx);
    expect(unknownRole.rejected[0].reason).toMatch(/в плане нет партии/);

    const badFilter = applyOperations(planWithBass(), [
      { op: 'set_part_filter', role: 'bass', filter: 'shelf', value: 60 },
    ], ctx);
    expect(badFilter.rejected[0].reason).toMatch(/hpf или lpf/);
  });

  it('сетка частот среза совпадает с полосами измерения', () => {
    expect(FILTER_CUTOFFS.hpf).toEqual([60, 150, 400]);
    expect(FILTER_CUTOFFS.lpf).toEqual([400, 1500, 4000]);
  });

  it('проверка среза: в отсекаемой полосе нет энергии — резать нечего', async () => {
    // Низкий тон и срез верха: в верхней полосе энергии нет, значит и
    // фильтр ничего не изменит.
    const bands = await measureLayerBands({ channels: tone(40), sampleRate: SAMPLE_RATE });
    const check = validateCut(bands, 'lpf', 4000);
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/ничего не меняет/);
  });
});
