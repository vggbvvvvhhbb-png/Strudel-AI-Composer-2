// Свинг в спеке → измеренный микротайминг в коде (D-164).
//
// ЧТО ЗАЩИЩАЕМ.
// 1. `swing` — не мёртвое поле: компилятор переносит его в groups[].lateMs.
// 2. Шкала та же, что в измерении (server/deepdive/audio/measure.js): 0.5 —
//    прямая сетка, больше — позже, меньше — раньше.
// 3. Формула ОДНА на оба пути (src/ir/groove.js) — своя копия не появится.
// 4. Свинг применяется к ролям-сеткам (хэты, перкуссия), а не к якорям.
// 5. Измеренный микротайминг группы — истина: свинг поверх него не считается.
// 6. Бюджет сдвига ±20 мс — тот же guardrail, что в IR.
// 7. Детерминизм: один вход — один выход, спека не мутируется.

import { describe, it, expect } from 'vitest';

import {
  applySwing,
  applySwingToGroups,
  swingOffsetMs,
  SWING_STRAIGHT,
  SWING_ROLES,
  SWING_UNIT,
} from '../../server/music/spec/swing.js';
import { compileTrackSpec } from '../../server/music/compiler/index.js';
import { checkSpec } from '../../server/music/spec/check.js';
import { repairSpec } from '../../server/music/compose/pipeline.js';
import { groupsFromPattern } from '../../server/music/spec/swing.js';
import { swingOffset, MAX_OFFSET_MS } from '../../src/ir/groove.js';

const SPEC = () => ({
  meta: { style: 'lo-fi', bpm: 100, key: 'Amin' },
  structure: {
    sections: [
      { name: 'intro', cycles: 8, energy: 0.4, harmony: 'Amin Fmin' },
      { name: 'verse', cycles: 8, energy: 0.7, harmony: 'Amin Gmin' },
    ],
  },
  parts: {
    roles: {
      HATS_1: {
        role: 'hats',
        activeIn: ['verse'],
        pattern: 'hh*8',
        sound: 's',
        groups: [{ sample: 'hh', steps: [0, 2, 4, 6, 8, 10, 12, 14], gain: 0.8 }],
        swing: 0.52,
      },
    },
  },
});

describe('свинг: перенос в groups[].lateMs (D-164)', () => {
  it('шкала измерения: 0.5 — прямая сетка, больше — позже, меньше — раньше', () => {
    expect(SWING_STRAIGHT).toBe(0.5);
    expect(swingOffsetMs(2, 0.5, 100)).toBe(0);
    expect(swingOffsetMs(2, 0.52, 100)).toBeGreaterThan(0);
    expect(swingOffsetMs(2, 0.48, 100)).toBeLessThan(0);
  });

  it('сдвигаются только шаги второй доли (2, 6, 10, 14)', () => {
    const moved = [];
    for (let step = 0; step < 16; step += 1) {
      if (swingOffsetMs(step, 0.52, 100)) moved.push(step);
    }
    expect(moved).toEqual([2, 6, 10, 14]);
    expect(SWING_UNIT).toBe(2);
  });

  it('величина сдвига считается по общей формуле IR', () => {
    // 100 BPM: такт 2400 мс, восьмая — 300 мс. Свинг 0.52 → 4% восьмой = 12 мс.
    expect(swingOffsetMs(2, 0.52, 100)).toBe(12);
    // Тот же результат даёт формула IR — своих вычислений здесь нет.
    const viaIr = swingOffset(2, 0.52, SWING_UNIT) * (240000 / 100);
    expect(Number(viaIr.toFixed(3))).toBe(12);
  });

  it('сдвиг ограничен бюджетом ±20 мс', () => {
    // Свинг 0.6 при 120 BPM дал бы 50 мс — бюджет срезает.
    expect(swingOffsetMs(2, 0.6, 120)).toBe(MAX_OFFSET_MS);
    expect(swingOffsetMs(2, 0.4, 120)).toBe(-MAX_OFFSET_MS);
  });

  it('группа делится: шаги сетки остаются, свингуемые уезжают в lateMs', () => {
    const groups = applySwingToGroups(
      [{ sample: 'hh', steps: [0, 2, 4, 6, 8, 10, 12, 14], gain: 0.8 }],
      { swing: 0.52, bpm: 100 },
    );
    expect(groups).toHaveLength(2);
    expect(groups[0].steps).toEqual([0, 4, 8, 12]);
    expect(groups[0].lateMs ?? 0).toBe(0);
    expect(groups[1].steps).toEqual([2, 6, 10, 14]);
    expect(groups[1].lateMs).toBe(12);
    expect(groups[1].sample).toBe('hh');
    expect(groups[1].gain).toBe(0.8);
  });

  it('прямая сетка (0.5) не меняет ничего', () => {
    const before = [{ sample: 'hh', steps: [0, 2, 4], gain: 0.8 }];
    const after = applySwingToGroups(before, { swing: 0.5, bpm: 100 });
    expect(after).toBe(before);
  });

  it('измеренный микротайминг группы — истина: свинг поверх него не считается', () => {
    const measured = [{ sample: 'hh', steps: [0, 2, 4, 6], gain: 0.8, lateMs: 7 }];
    const after = applySwingToGroups(measured, { swing: 0.6, bpm: 100 });
    expect(after).toBe(measured);
    expect(after[0].lateMs).toBe(7);
  });

  it('свинг применяется только к ролям-сеткам', () => {
    expect(SWING_ROLES.has('hats')).toBe(true);
    expect(SWING_ROLES.has('perc')).toBe(true);
    expect(SWING_ROLES.has('kick')).toBe(false);
    const spec = SPEC();
    spec.parts.roles.KICK_1 = {
      role: 'kick',
      activeIn: ['verse'],
      pattern: 'bd*4',
      sound: 's',
      groups: [{ sample: 'bd', steps: [0, 4, 8, 12], gain: 0.9 }],
      swing: 0.6,
    };
    const swung = applySwing(spec);
    expect(swung.parts.roles.KICK_1.groups).toBe(spec.parts.roles.KICK_1.groups);
    expect(swung.parts.roles.HATS_1.groups).not.toBe(spec.parts.roles.HATS_1.groups);
  });

  it('спека не мутируется', () => {
    const spec = SPEC();
    const before = JSON.stringify(spec);
    applySwing(spec);
    expect(JSON.stringify(spec)).toBe(before);
  });

  it('детерминизм: два прогона дают один и тот же результат', () => {
    const a = applySwing(SPEC());
    const b = applySwing(SPEC());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('секционные переопределения тоже переносят свинг', () => {
    const spec = SPEC();
    spec.parts.roles.HATS_1.sections = {
      verse: { groups: [{ sample: 'hh', steps: [0, 2, 4, 6], gain: 0.7 }] },
    };
    const swung = applySwing(spec);
    expect(swung.parts.roles.HATS_1.sections.verse.groups).toHaveLength(2);
    expect(swung.parts.roles.HATS_1.sections.verse.groups[1].lateMs).toBe(12);
  });
});

describe('свинг: компилятор', () => {  it('код получает .late(ms(x)) и константу ms', () => {
    const code = compileTrackSpec(SPEC());
    expect(code).toContain('const ms = x => x * (100/4) / 60000');
    expect(code).toContain('.late(ms(12))');
    // Шаги сетки — без сдвига.
    expect(code).toContain('.beat("0,4,8,12",16)');
    expect(code).toContain('.beat("2,6,10,14",16)');
  });

  it('движковые способы свинга не появляются', () => {
    const code = compileTrackSpec(SPEC());
    expect(code).not.toContain('.swingBy(');
    expect(code).not.toContain('.swing(');
  });

  it('одинаковый вход — одинаковый код', () => {
    expect(compileTrackSpec(SPEC())).toBe(compileTrackSpec(SPEC()));
  });

  it('checkSpec: при groups и роли-сетке свинг применён — предупреждения нет', () => {
    const checked = checkSpec(SPEC());
    expect(checked.ok).toBe(true);
    expect(checked.warnings.filter((line) => line.includes('.swing'))).toEqual([]);
  });

  it('checkSpec: без groups свинг не к чему применить — предупреждение есть', () => {
    const spec = SPEC();
    delete spec.parts.roles.HATS_1.groups;
    const checked = checkSpec(spec);
    expect(checked.warnings.join(' ')).toMatch(/swing/);
    expect(checked.warnings.join(' ')).toMatch(/lateMs/);
  });

  it('checkSpec: у роли-не-сетки свинг не применяется — предупреждение есть', () => {
    const spec = SPEC();
    spec.parts.roles.HATS_1.role = 'kick';
    const checked = checkSpec(spec);
    expect(checked.warnings.join(' ')).toMatch(/swing/);
  });
});

describe('свинг: достижимость из compose-пути', () => {
  const rawSpec = (swing) => ({
    meta: { style: 'lo-fi', bpm: 100, key: 'Amin' },
    structure: {
      sections: [
        { name: 'intro', cycles: 8, energy: 0.4, harmony: 'Amin Fmin' },
        { name: 'verse', cycles: 8, energy: 0.7, harmony: 'Amin Gmin' },
      ],
    },
    parts: {
      roles: {
        HATS_1: {
          role: 'hats',
          activeIn: ['verse'],
          pattern: 'hh*8',
          sound: 'hh',
          ...(swing === undefined ? {} : { swing }),
        },
      },
    },
  });

  it('модель задаёт только долю — сетку шагов собирает код', () => {
    const fixed = repairSpec(rawSpec(0.56), 'lo-fi');
    const groups = fixed.parts.roles.HATS_1.groups;
    expect(Array.isArray(groups)).toBe(true);
    expect(groups[0].sample).toBe('hh');
    expect(groups[0].steps).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
    expect(fixed.parts.roles.HATS_1.swing).toBe(0.56);
  });

  it('без свинга группы не строятся — ритм не трогаем', () => {
    const fixed = repairSpec(rawSpec(undefined), 'lo-fi');
    expect(fixed.parts.roles.HATS_1.groups).toBeUndefined();
  });

  it('значение вне шкалы измерения отбрасывается', () => {
    const fixed = repairSpec(rawSpec(7), 'lo-fi');
    expect(fixed.parts.roles.HATS_1.swing).toBeUndefined();
    expect(fixed.parts.roles.HATS_1.groups).toBeUndefined();
  });

  it('чужое имя сэмпла в паттерне — группы не строятся', () => {
    const groups = groupsFromPattern('bd vinyl', { allowed: ['bd'] });
    expect(groups).toBeNull();
  });

  it('чередование и замедление сеткой 1/16 не выражаются — группы не строятся', () => {
    expect(groupsFromPattern('<bd sd>', { allowed: ['bd', 'sd'] })).toBeNull();
    expect(groupsFromPattern('bd/2', { allowed: ['bd'] })).toBeNull();
  });

  it('из паттерна собираются отдельные группы по сэмплам', () => {
    const groups = groupsFromPattern('bd*2 sd*2', { allowed: ['bd', 'sd'] });
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.sample).sort()).toEqual(['bd', 'sd']);
  });
});
