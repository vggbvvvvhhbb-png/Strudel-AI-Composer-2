// Мост панорамы: шкала студии −1…1 → шкала движка 0…1 (D-165).
//
// ЗАЧЕМ ТЕСТ. Студия хранит `mix.pan` в шкале −1…1 с центром 0
// (src/studio/model.js), а движок ждёт 0…1 с центром 0.5 (измерено:
// superdough). Без моста компилятор студии писал `.pan(-0.3)` — значение,
// которого в движке нет (промт §6.4 это прямо запрещает).

import { describe, it, expect } from 'vitest';

import { projectFromSpec } from '../../src/studio/model.js';
import { compileProject } from '../../src/studio/compile.js';
import { SPEC } from '../fixtures/studio-spec.js';

const codeWithPan = (pan) => {
  const model = projectFromSpec(SPEC, { id: 'pan' });
  model.mix.parts.hats.pan = pan;
  return compileProject(model).code;
};

describe('панорама: мост студия → движок (D-165)', () => {
  it('центр студии (0) не пишется в код — центр движка и есть 0.5', () => {
    expect(codeWithPan(0)).not.toContain('.pan(');
  });

  it('край влево (−1) → 0', () => {
    expect(codeWithPan(-1)).toContain('.pan(0)');
  });

  it('край вправо (+1) → 1', () => {
    expect(codeWithPan(1)).toContain('.pan(1)');
  });

  it('половина вправо (+0.5) → 0.75, а не 0.5', () => {
    // 0.5 в движке — это ЦЕНТР. Без моста половинный сдвиг вправо звучал бы
    // как мёртвый центр — тихая потеря баланса.
    expect(codeWithPan(0.5)).toContain('.pan(0.75)');
  });

  it('левая половина (−0.5) → 0.25, отрицательных значений в коде нет', () => {
    const code = codeWithPan(-0.5);
    expect(code).toContain('.pan(0.25)');
    expect(code).not.toMatch(/\.pan\(-\d/);
  });

  it('в коде нет ни одного отрицательного значения панорамы', () => {
    for (const pan of [-1, -0.75, -0.5, -0.25, 0.25, 0.5, 0.75, 1]) {
      expect(codeWithPan(pan), `pan=${pan}`).not.toMatch(/\.pan\(-\d/);
    }
  });
});
