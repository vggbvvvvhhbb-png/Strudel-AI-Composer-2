// Контур ответа агента: §5 (протокол отказов), §7 (формат), §8 (чек-лист).
//
// ЧТО ЗАЩИЩАЕМ.
// 1. Промт — не документ, а контур: ключи таблицы §5 совпадают со словарём
//    протокола в коде.
// 2. Ответ без модели тоже отвечает по контракту §7.
// 3. Деградация всегда названа: протокол дописывает то, чего агент не сказал.
// 4. Выдуманный источник — ошибка, а не украшение.
// 5. Запрещённые идиомы в коде ловятся чек-листом §8.
// 6. «Нет данных» — честный статус пункта, а не «галочка».

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseAnswer,
  renderAnswer,
  validateAnswer,
  runChecklist,
  SECTION_TITLES,
  PROVENANCE_TAGS,
} from '../../server/agent/answer/contract.js';
import {
  FAILURE_PROTOCOL,
  collectNotices,
  failureNotice,
  factsFromResult,
  sourcesFromResult,
} from '../../server/agent/answer/protocol.js';
import { finalizeAnswer, renderDeterministicAnswer } from '../../server/agent/answer/finalize.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../..');
const template = readFileSync(join(root, 'server/prompts/system-monumental.md'), 'utf8');

describe('§5 протокол отказов: промт и код говорят одно', () => {
  it('ключи таблицы §5 совпадают со словарём протокола', () => {
    const section = template.split('## §5.')[1] ?? '';
    const rows = section.split('\n')
      .filter((line) => line.trim().startsWith('|') && !line.includes('---') && !line.includes('ситуация'))
      .map((line) => line.split('|')[1]?.trim() ?? '')
      .map((cell) => cell.replace(/`/g, '').split(' ')[0])
      .filter(Boolean);
    expect(rows.length).toBeGreaterThan(5);
    for (const key of rows) {
      expect(Object.keys(FAILURE_PROTOCOL), `ключ «${key}» есть в словаре протокола`).toContain(key);
    }
    // И наоборот: каждая ситуация словаря описана в промте.
    for (const key of Object.keys(FAILURE_PROTOCOL)) {
      expect(rows, `ситуация «${key}» описана в промте`).toContain(key);
    }
  });

  it('у каждой ситуации есть действие и фраза пользователю', () => {
    for (const [key, entry] of Object.entries(FAILURE_PROTOCOL)) {
      expect(entry.action, key).toBeTruthy();
      expect(entry.user, key).toBeTruthy();
    }
  });

  it('факты достаются из результата инструмента, а не из текста', () => {
    expect(factsFromResult('compose_spec', { ok: true, usedFallback: true }).usedFallback).toBe(true);
    expect(factsFromResult('web_search', { ok: false, available: false }).available).toBe(false);
    expect(factsFromResult('library_search', { ok: true, hits: [] }).empty).toBe(true);
    expect(factsFromResult('library_search', { ok: true, hits: [{ id: 'x' }] }).empty).toBe(false);
  });

  it('источники берутся только из инструментов', () => {
    expect(sourcesFromResult('web_search', { results: [{ url: 'https://a.example' }] })).toEqual(['https://a.example']);
    expect(sourcesFromResult('web_fetch', { source: 'https://b.example' })).toEqual(['https://b.example']);
    expect(sourcesFromResult('compose_spec', { code: 'x' })).toEqual([]);
  });

  it('заметки собираются по фактам, а не по порядку', () => {
    const notices = collectNotices([
      { tool: 'web_search', ok: false, reason: 'нет ключа', facts: { available: false, failed: true } },
      { tool: 'compose_spec', ok: true, facts: { usedFallback: true } },
    ]);
    const situations = notices.map((notice) => notice.situation);
    expect(situations).toContain('internet_unavailable');
    expect(situations).toContain('used_fallback');
    expect(failureNotice('used_fallback')).toMatch(/модель не ответила/);
  });

  it('инструмент вне режима — отдельная ситуация', () => {
    const notices = collectNotices([], { deniedTools: ['edit_part'], mode: 'research' });
    expect(notices[0].situation).toBe('tool_not_in_mode');
    expect(notices[0].text).toMatch(/режим/);
  });
});

describe('§7 контракт ответа', () => {
  const answer = [
    '## Обоснование',
    'Лад A minor (знания), темп 84 — измерение.',
    '',
    '## Код',
    '```',
    'setCpm(84/4)',
    '```',
    '',
    '## Состояние',
    'Спека собрана моделью (ресёрч не понадобился).',
    '',
    '## Источники',
    'https://real.example',
  ].join('\n');

  it('ответ разбирается на секции', () => {
    const { sections, order } = parseAnswer(answer);
    expect(order).toEqual(['Обоснование', 'Код', 'Состояние', 'Источники']);
    expect(sections['Обоснование']).toMatch(/A minor/);
    expect(sections['Код']).toMatch(/setCpm/);
  });

  it('секции собираются обратно в порядке §7', () => {
    const { sections } = parseAnswer(answer);
    const rendered = renderAnswer(sections);
    expect(rendered.indexOf('## Обоснование')).toBeLessThan(rendered.indexOf('## Код'));
    expect(rendered.indexOf('## Код')).toBeLessThan(rendered.indexOf('## Состояние'));
  });

  it('хороший ответ проходит контракт без замечаний об ошибках', () => {
    const findings = validateAnswer(answer, { mode: 'composer', sources: ['https://real.example'], code: 'setCpm(84/4)' });
    const errors = findings.filter((finding) => finding.severity === 'error');
    expect(errors).toEqual([]);
  });

  it('выдуманный источник — ошибка', () => {
    const findings = validateAnswer(answer, { mode: 'composer', sources: ['https://other.example'], code: 'x' });
    const phantom = findings.find((finding) => finding.id === 'phantom-source');
    expect(phantom).toBeTruthy();
    expect(phantom.severity).toBe('error');
  });

  it('незаполненная обязательная секция — замечание', () => {
    const findings = validateAnswer('## Обоснование\nЛад A minor (знания).', { mode: 'composer', code: null });
    const missing = findings.filter((finding) => finding.id.startsWith('section-missing'));
    expect(missing.length).toBeGreaterThan(0);
  });

  it('факты без пометки происхождения — замечание', () => {
    const findings = validateAnswer('## Обоснование\nЛад A minor, темп 84.', { mode: 'composer' });
    expect(findings.some((finding) => finding.id === 'provenance-missing')).toBe(true);
  });

  it('пометки происхождения — это слова из §7.1', () => {
    expect(PROVENANCE_TAGS).toContain('нет данных');
    expect(PROVENANCE_TAGS).toContain('измерение');
  });
});

describe('§8 чек-лист перед отправкой', () => {
  it('запрещённые идиомы в коде ловятся', () => {
    const { findings } = runChecklist({ text: '## Обоснование\nA minor (знания)', code: '$H: s("hh").swingBy(0.12, 8)' });
    const forbidden = findings.find((finding) => finding.id === 'forbidden');
    expect(forbidden.status).toBe('fail');
    expect(forbidden.detail).toMatch(/дублирует/);
  });

  it('чистый код проходит проверку идiom', () => {
    const { findings } = runChecklist({
      text: '## Обоснование\nA minor (знания)',
      code: 'const HATS_1 = s("hh").beat("0,4,8,12",16)\n$HATS: arrange([16, HATS_1])._scope()',
    });
    expect(findings.find((finding) => finding.id === 'forbidden').status).toBe('ok');
  });

  it('символьный скор рядом со словом «качество» без пометки — провал', () => {
    const { findings } = runChecklist({ text: 'Качество трека: 0.92' });
    expect(findings.find((finding) => finding.id === 'score-honesty').status).toBe('fail');
  });

  it('пункт, который нечем проверить, честно помечен «нет данных»', () => {
    const { findings } = runChecklist({ text: '## Обоснование\nA minor (знания)' });
    expect(findings.find((finding) => finding.id === 'theme').status).toBe('no-data');
    expect(findings.find((finding) => finding.id === 'acceptance').status).toBe('no-data');
  });

  it('ошибки валидации кода — провал пункта', () => {
    const { findings } = runChecklist({ text: '## Обоснование\nA minor (знания)', code: 'x', errors: ['syntax: сломан парсер'] });
    expect(findings.find((finding) => finding.id === 'validated').status).toBe('fail');
  });

  it('чек-лист содержит все пункты §8 промта', () => {
    const { findings } = runChecklist({ text: '## Обоснование\nA minor (знания)' });
    expect(findings.length).toBeGreaterThanOrEqual(12);
  });
});

describe('финализация ответа', () => {
  it('текст модели сохраняется дословно, недостающее дописывается', () => {
    const answer = '## Обоснование\nЛад A minor (знания).';
    const finalized = finalizeAnswer({
      answer,
      mode: 'composer',
      observations: [{ tool: 'web_search', ok: false, reason: 'нет ключа', facts: { available: false, failed: true } }],
    });
    expect(finalized.text.startsWith(answer)).toBe(true);
    expect(finalized.text).toMatch(/интернет недоступен/);
    expect(finalized.notices.map((notice) => notice.situation)).toContain('internet_unavailable');
  });

  it('сказанное агентом не дублируется', () => {
    const answer = '## Состояние\nИнтернет недоступен — собрано по нашей библиотеке.';
    const finalized = finalizeAnswer({
      answer,
      mode: 'research',
      observations: [{ tool: 'web_search', ok: false, reason: 'нет ключа', facts: { available: false, failed: true } }],
    });
    expect(finalized.addition).toBe('');
  });

  it('ответ без модели отвечает по контракту', () => {
    const text = renderDeterministicAnswer({
      goal: 'собрать бит',
      observations: [{ tool: 'library_search', ok: true, summary: 'найдено 3' }],
      notices: collectNotices([{ tool: 'compose_spec', ok: true, facts: { usedFallback: true } }]),
    });
    expect(text).toMatch(/## Обоснование/);
    expect(text).toMatch(/## Состояние/);
    expect(text).toMatch(/модель не ответила/);
  });

  it('у секций ответа есть названия из контракта', () => {
    expect(SECTION_TITLES).toContain('Источники');
    expect(SECTION_TITLES).toContain('Приёмка');
  });
});
