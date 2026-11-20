// Кэш стиля: сверка ДО модели (D-170) и проброс результата инструмента (D-169).
//
// ЧТО ПРОВЕРЯЕМ.
// 1. Стиль, который уже исследован, попадает в модель как готовые константы —
//    без повторного поиска. Обещание §2 («повторный запрос стиля идёт из
//    кэша») держится на коде, а не на памяти модели.
// 2. Результат `style_constants` доходит до модели целиком: сами константы и
//    признак «из кэша». Раньше модель получала `ok: true` без констант —
//    инструмент отрабатывал впустую.
// 3. Совпадение стиля и запроса — эвристика, а не факт: лишние совпадения
//    не должны срабатывать.
//
// Инструменты и схемы настоящие; модель — подставная функция.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { matchCachedStyle, cachedStyleBlock, cachedStyleSummary } from '../../server/agent/research/cache-probe.js';
import { writeConstantsCache } from '../../server/agent/research/constants.js';
import { runNativeAgent } from '../../server/agent/native.js';
import { SessionGuard } from '../../server/agent/guard.js';
import { MODES } from '../../server/agent/modes.js';

const CONSTANTS = {
  genre: 'phonk drift',
  bpm_range: [120, 135],
  typical_key: 'F minor / G minor',
  drum_pattern: 'distorted 808 kick, rolling hi-hats 1/32',
  timbre_keywords: ['distorted bass', 'vhs saturation'],
  mixing_rules: ['kick mono center'],
  strudel_hints: 's("808bd"), .lpf(300)',
  sources: ['https://example.test/phonk'],
  confidence: 'partial',
};

let tmpDir = '';
let cacheFile = '';

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'strudel-cache-probe-'));
  cacheFile = join(tmpDir, 'style-constants.json');
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(cacheFile, { force: true });
});

/** Окружение агента с собственным файлом кэша. */
function env() {
  return { STYLE_CONSTANTS_CACHE: cacheFile };
}

/** Раунд, где модель просит инструменты. */
function toolRound(calls) {
  return {
    content: null,
    toolCalls: calls.map((call, i) => ({
      id: `call_${i}`,
      name: call.tool,
      arguments: call.args ?? {},
    })),
  };
}

/** Финальный раунд: текст без вызовов. */
function textRound(text) {
  return { content: text, toolCalls: [] };
}

describe('зонд кэша: совпадение стиля', () => {
  it('многословный стиль находится по запросу', () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const hit = matchCachedStyle('сделай бит в стиле phonk drift', { path: cacheFile });
    expect(hit).toBeTruthy();
    expect(hit.style).toBe('phonk drift');
    expect(hit.constants.bpm_range).toEqual([120, 135]);
  });

  it('регистр и пунктуация не мешают', () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    expect(matchCachedStyle('Сделай Phonk-Drift, пожалуйста', { path: cacheFile })).toBeTruthy();
  });

  it('чужой стиль не подставляется', () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    expect(matchCachedStyle('сделай бит в стиле melodic techno', { path: cacheFile })).toBeNull();
  });

  it('однословный стиль требует слова «стиль» рядом', () => {
    writeConstantsCache('techno', { ...CONSTANTS, genre: 'techno' }, cacheFile);
    // «в стиле techno» — совпадение.
    expect(matchCachedStyle('трек в стиле techno', { path: cacheFile })).toBeTruthy();
    // Просто слово «techno» без указания стиля — не совпадение.
    expect(matchCachedStyle('сравни два техно трека', { path: cacheFile })).toBeNull();
  });

  it('константы вне схемы в кэш не попадают', () => {
    writeConstantsCache('broken', { genre: 'x' }, cacheFile);
    expect(matchCachedStyle('трек в стиле broken', { path: cacheFile })).toBeNull();
  });

  it('пустой кэш — не совпадение, а не ошибка', () => {
    expect(matchCachedStyle('любой запрос', { path: cacheFile })).toBeNull();
  });
});

describe('блок кэша для модели', () => {
  it('в блоке есть факты, источники и честная уверенность', () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const hit = matchCachedStyle('стиль phonk drift', { path: cacheFile });
    const block = cachedStyleBlock(hit);
    expect(block).toContain('КЭШ СТИЛЯ');
    expect(block).toContain('120–135');
    expect(block).toContain('F minor / G minor');
    expect(block).toContain('partial');
    expect(block).toContain('https://example.test/phonk');
    // Модель не должна искать стиль заново — это сказано прямо.
    expect(block).toMatch(/НЕ исследуй/i);
  });

  it('краткое резюме для панели говорит, что стиль уже исследован', () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const hit = matchCachedStyle('стиль phonk drift', { path: cacheFile });
    expect(cachedStyleSummary(hit)).toContain('уже исследован');
  });
});

describe('нативный цикл: кэш-первым (D-170)', () => {
  it('стиль из кэша попадает в модель и в панель', async () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const seen = [];
    const events = [];
    for await (const event of runNativeAgent({
      prompt: 'сделай бит в стиле phonk drift',
      mode: MODES.research,
      env: env(),
      guard: new SessionGuard(),
      completeChatTools: async ({ messages }) => {
        seen.push(messages);
        return textRound('Готово.');
      },
    })) {
      events.push(event);
    }

    const hit = events.find((event) => event.type === 'cache_hit');
    expect(hit).toBeTruthy();
    expect(hit.style).toBe('phonk drift');
    expect(hit.sources).toEqual(['https://example.test/phonk']);

    const system = seen[0].find((message) => message.role === 'system').content;
    expect(system).toContain('КЭШ СТИЛЯ');
    expect(system).toContain('phonk drift');
    expect(system).toContain('120–135');
  });

  it('без кэша модель не получает кэш-блок', async () => {
    const seen = [];
    for await (const event of runNativeAgent({
      prompt: 'сделай бит в стиле phonk drift',
      mode: MODES.research,
      env: env(),
      guard: new SessionGuard(),
      completeChatTools: async ({ messages }) => {
        seen.push(messages);
        return textRound('Готово.');
      },
    })) {
      // пустой цикл — только чтобы дождаться ответа модели
      void event;
    }
    const system = seen[0].find((message) => message.role === 'system').content;
    expect(system).not.toContain('КЭШ СТИЛЯ');
  });
});

describe('нативный цикл: результат инструмента доходит до модели (D-169)', () => {
  it('константы и признак «из кэша» видны модели', async () => {
    // Переписка мутируется на месте, поэтому содержимое tool-сообщений
    // снимается копией на каждом раунде, а не читается из общего массива.
    const toolMessages = [];
    let round = 0;
    for await (const event of runNativeAgent({
      prompt: 'исследуй стиль phonk drift и запиши константы',
      mode: MODES.research,
      env: env(),
      guard: new SessionGuard(),
      completeChatTools: async ({ messages }) => {
        toolMessages.push(messages.filter((m) => m.role === 'tool').map((m) => m.content));
        round += 1;
        if (round === 1) {
          return toolRound([{ tool: 'style_constants', args: { style: 'phonk drift', constants: CONSTANTS } }]);
        }
        if (round === 2) {
          return toolRound([{ tool: 'style_constants', args: { style: 'phonk drift' } }]);
        }
        return textRound('Готово.');
      },
    })) {
      void event;
    }

    // Снимок сделан ДО вызова модели: на первом раунде tool-сообщений ещё
    // нет, они появляются после выполнения инструмента. Поэтому запись видна
    // на втором снимке, а чтение — на третьем.
    const written = JSON.parse(toolMessages[1][0]);
    expect(written.ok).toBe(true);
    expect(written.cached).toBe(false);
    expect(written.constants.genre).toBe('phonk drift');
    expect(written.constants.sources).toEqual(['https://example.test/phonk']);

    // Второй вызов: тот же стиль — из кэша, и константы снова в руках модели.
    const read = JSON.parse(toolMessages[2][1]);
    expect(read.ok).toBe(true);
    expect(read.cached).toBe(true);
    expect(read.constants.bpm_range).toEqual([120, 135]);
  });

  it('источники констант считаются реальными URL для ответа', async () => {
    const { sourcesFromResult, factsFromResult } = await import('../../server/agent/answer/protocol.js');
    const sources = sourcesFromResult('style_constants', { constants: CONSTANTS });
    expect(sources).toEqual(['https://example.test/phonk']);
    const facts = factsFromResult('style_constants', { ok: true, cached: true, style: 'phonk drift', constants: CONSTANTS });
    expect(facts.fromCache).toBe(true);
    expect(facts.hasConstants).toBe(true);
  });
});
