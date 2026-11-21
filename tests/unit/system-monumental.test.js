// Политика качества и системный промт агента «MAXIMUM QUALITY».
//
// ЧТО ЗАЩИЩАЕМ.
// 1. Промт и политика не расходятся: числа приёмки в промте — те же, что в
//    коде приёмки (src/audio/metrics-report.js), а не «примерно такие».
// 2. Промт не ссылается на несуществующие инструменты, режимы и ключи.
// 3. Белый список сэмплов в политике совпадает с реестром банков.
// 4. Ни одно «магическое число» не зашито в промт: все коридоры приходят из
//    quality-policy.yaml, неизвестный ключ останавливает загрузку.
// 5. Промт не учит идиомам, которые ломают ритм (свинг — измеренный
//    микротайминг, а не .swingBy(): D-076).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  loadPolicy,
  parsePolicy,
  policyValue,
  policyKeysIn,
  renderPolicy,
  splitLayers,
  formatPolicyValue,
} from '../../server/prompts/policy.js';
import { monumental } from '../../server/prompts.js';
import { monumentalText, nativeMessages } from '../../server/agent/prompts.js';
import { MODES } from '../../server/agent/modes.js';
import { TOOLS } from '../../server/agent/tools.js';
import { compileTrackSpec, compile } from '../../server/music/compiler/index.js';
import { checkSpec } from '../../server/music/spec/check.js';
import { ACCEPTANCE } from '../../src/audio/metrics-report.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../..');
const read = (relative) => readFileSync(join(root, relative), 'utf8');

const template = read('server/prompts/system-monumental.md');
const banks = JSON.parse(read('server/music/data/sample-banks.json')).banks;
const bankNames = new Set();
for (const bank of Object.values(banks)) {
  for (const name of bank.names || []) bankNames.add(name);
}

describe('quality-policy.yaml', () => {
  it('парсится и содержит ожидаемые разделы', () => {
    const policy = loadPolicy();
    expect(Object.keys(policy)).toEqual(expect.arrayContaining([
      'meta', 'audio_acceptance', 'engine', 'demucs', 'spec', 'timbre', 'samples', 'tools', 'research', 'ab_test',
    ]));
  });

  it('каждое число приёмки совпадает с кодом приёмки', () => {
    const policy = loadPolicy();
    expect(policyValue('audio_acceptance.target_lufs', policy)).toBe(ACCEPTANCE.targetLufs);
    expect(policyValue('audio_acceptance.lufs_corridor_min', policy)).toBe(ACCEPTANCE.lufsCorridor[0]);
    expect(policyValue('audio_acceptance.lufs_corridor_max', policy)).toBe(ACCEPTANCE.lufsCorridor[1]);
    expect(policyValue('audio_acceptance.true_peak_ceiling_dbtp', policy)).toBe(ACCEPTANCE.truePeakCeilingDbtp);
    expect(policyValue('audio_acceptance.headroom_db', policy)).toBe(ACCEPTANCE.headroomDb);
    expect(policyValue('audio_acceptance.voice_peak_dbfs', policy)).toBe(ACCEPTANCE.voicePeakDbfs);
    expect(policyValue('audio_acceptance.repeatability_lufs_delta_db', policy)).toBe(ACCEPTANCE.repeatabilityLufsDeltaDb);
  });

  it('коридор полос честно помечен как «нет данных»', () => {
    expect(policyValue('audio_acceptance.band_corridors')).toBeNull();
    expect(formatPolicyValue(null)).toBe('нет данных');
  });

  it('инструменты в политике совпадают с реестром агента', () => {
    const policy = loadPolicy();
    const available = policyValue('tools.available', policy);
    const planned = policyValue('tools.planned', policy);
    const nonexistent = policyValue('tools.nonexistent', policy);
    const real = TOOLS.filter((tool) => !tool.planned).map((tool) => tool.id);
    const stubs = TOOLS.filter((tool) => tool.planned).map((tool) => tool.id);
    expect([...available].sort()).toEqual([...real].sort());
    expect([...planned].sort()).toEqual([...stubs].sort());
    for (const id of nonexistent) {
      expect(TOOLS.some((tool) => tool.id === id)).toBe(false);
    }
  });

  it('вайтлисты режимов в политике совпадают с modes.js', () => {
    const policy = loadPolicy();
    for (const [mode, tools] of Object.entries(policyValue('tools.mode_tools', policy))) {
      expect(MODES[mode].tools).toEqual(tools);
    }
  });

  it('белый список сэмплов совпадает с реестром банков', () => {
    const policy = loadPolicy();
    const whitelist = policyValue('samples.whitelist', policy);
    expect(whitelist.length).toBeGreaterThan(30);
    // Имена — строки: без кавычек YAML читает «808» как число, и имя сэмпла
    // превращается в 808 (такая ошибка уже была — регресс).
    for (const name of whitelist) {
      expect(typeof name, `имя ${name} — строка`).toBe('string');
    }
    for (const name of whitelist) {
      expect(bankNames.has(name), `сэмпл ${name} есть в реестре банков`).toBe(true);
    }
    expect(new Set(whitelist).size).toBe(whitelist.length);
  });

  it('список стилей совпадает со схемой спеки', () => {
    const policy = loadPolicy();
    const schema = read('src/schemas/track-spec.schema.js');
    const block = schema.match(/style: z\.enum\(\[([\s\S]*?)\]\)/);
    const fromSchema = block[1]
      .split(',')
      .map((item) => item.trim().replace(/^'|'$/g, ''))
      .filter(Boolean);
    expect(policyValue('spec.styles', policy)).toEqual(fromSchema);
  });

  it('лестница деградации совпадает с кодом воркера', () => {
    const policy = loadPolicy();
    const worker = read('server/deepdive/analysis/ddworker/memory.py');
    for (const step of policyValue('demucs.ladder', policy)) {
      expect(worker).toContain(`"step": "${step}"`);
    }
    expect(policyValue('demucs.model_default', policy)).toBe('htdemucs');
  });

  it('неизвестный ключ — исключение, а не ноль', () => {
    expect(() => policyValue('audio_acceptance.нет_такого')).toThrow(/quality-policy/);
    expect(() => renderPolicy('{{audio_acceptance.нет_такого}}')).toThrow(/quality-policy/);
    expect(() => renderPolicy('{{не ключ}}')).toThrow(/недопустимый ключ/);
  });

  it('парсер отвергает неподдерживаемый YAML, а не разбирает его молча', () => {
    expect(() => parsePolicy('a: 1\n  b: 2\n')).toThrow();
  });
});

describe('системный промт агента', () => {
  it('все ключи шаблона существуют в политике', () => {
    for (const key of policyKeysIn(template)) {
      expect(() => policyValue(key), `ключ ${key} есть в политике`).not.toThrow();
    }
  });

  it('после подстановки не остаётся плейсхолдеров', () => {
    expect(monumental.full).not.toMatch(/\{\{/);
    expect(monumental.doctrine).not.toMatch(/\{\{/);
    expect(monumental.rules).not.toMatch(/\{\{/);
  });

  it('коридор приёмки в тексте совпадает с кодом', () => {
    const flat = monumental.full.replace(/\s+/g, ' ');
    expect(flat).toContain(`цель ${ACCEPTANCE.targetLufs} LUFS-I`);
    expect(flat).toContain(`коридор ${ACCEPTANCE.lufsCorridor[0]}…${ACCEPTANCE.lufsCorridor[1]}`);
    expect(flat).toContain(`≤ ${ACCEPTANCE.truePeakCeilingDbtp} dBTP`);
    expect(flat).toContain('нет данных');
  });

  it('разделён на два слоя', () => {
    const layers = splitLayers(template);
    expect(layers.doctrine.length).toBeGreaterThan(1000);
    expect(layers.rules.length).toBeGreaterThan(1000);
    expect(layers.doctrine).toContain('§0.');
    expect(layers.rules).toContain('§4.');
    // Слои не пересекаются: правил в доктрине нет.
    expect(layers.doctrine).not.toContain('§4. КОНВЕЙЕР');
  });

  it('доктрина попадает во все режимы, правила — только в музыкальные', () => {
    expect(monumentalText('chat')).toContain('§0.');
    expect(monumentalText('chat')).not.toContain('§4.');
    expect(monumentalText('research')).not.toContain('§4.');
    expect(monumentalText('composer')).toContain('§4.');
    expect(monumentalText('director')).toContain('§4.');
    expect(monumentalText('hunter')).toContain('§4.');
  });

  it('называет только существующие инструменты', () => {
    for (const tool of TOOLS) {
      expect(monumental.full, `инструмент ${tool.id} назван в промте`).toContain(tool.id);
    }
    // Фантомные инструменты упоминаются только как «не существует» — иначе
    // модель решит, что их можно вызвать.
    const policy = loadPolicy();
    const phantom = policyValue('tools.nonexistent', policy);
    expect(phantom.length).toBeGreaterThan(0);
    for (const id of phantom) {
      expect(TOOLS.some((tool) => tool.id === id)).toBe(false);
      expect(monumental.full).toContain(id);
    }
    expect(monumental.full).toContain('НЕ СУЩЕСТВУЕТ');
  });

  it('не учит идиомам, которые ломают ритм (D-076)', () => {
    // Свинг — измеренный микротайминг, .swingBy() в 1.3.0 дублирует события.
    expect(monumental.full).not.toContain('.swingBy(depth, subdivision)');
    expect(monumental.full).toContain('.swingBy()');
    expect(monumental.full).toContain('дублирует события');
    // ms() — не экспорт движка: в Strudel это выбор лада.
    expect(monumental.full).toContain('const ms = x => x * (BPM/4) / 60000');
  });

  it('системный промт агента содержит доктрину', () => {
    const system = nativeMessages({ mode: 'composer', prompt: 'сделай трек' })[0].content;
    expect(system).toContain('§0.');
    expect(system).toContain('§4.');
    expect(system).not.toMatch(/\{\{/);
  });
});

describe('свинг: D-076 (измеренный микротайминг, а не .swingBy)', () => {
  const specWithSwing = () => ({
    meta: { style: 'lo-fi', bpm: 84, key: 'Amin' },
    structure: {
      sections: [
        { name: 'intro', cycles: 4, energy: 0.4, harmony: 'Amin Fmin' },
        { name: 'verse', cycles: 12, energy: 0.7, harmony: 'Amin Gmin' },
      ],
    },
    parts: {
      roles: {
        BASS_1: {
          role: 'bass',
          activeIn: ['verse'],
          pattern: '0 ~ 3 ~',
          sound: 'sine',
          swing: 0.6,
        },
      },
    },
  });

  it('компилятор не печатает .swingBy — он дублирует события', () => {
    const code = compileTrackSpec(specWithSwing());
    expect(code).not.toContain('.swingBy(');
    expect(code).not.toContain('.swing(');
  });

  it('checkSpec предупреждает, что swing без groups не применён', () => {
    const checked = checkSpec(specWithSwing());
    expect(checked.ok).toBe(true);
    expect(checked.warnings.join(' ')).toMatch(/swing/);
    expect(checked.warnings.join(' ')).toMatch(/lateMs/);
  });

  it('предупреждение доходит до результата компиляции', () => {
    const result = compile(specWithSwing());
    expect(result.warnings.join(' ')).toMatch(/swing/);
  });
});
