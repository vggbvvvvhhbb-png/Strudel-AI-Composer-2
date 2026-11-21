// Кэш стиля не должен ломать откат агента (D-172).
//
// ЧТО ПРОВЕРЯЕМ. Нативный путь агента при провайдере без вызовов инструментов
// обязан откатиться на текстовый план и всё равно ответить. Откат
// разрешается, пока пользователю НИЧЕГО не показано.
//
// РЕГРЕСС. Событие `cache_hit` (D-170) — локальный факт о кэше стиля, а не
// вывод модели. Раньше оно увеличивало счётчик «уже показано» — и при
// провайдере без вызовов инструментов агент падал вместо отката. На живых
// ключах это не видно (relay.fast вызовы умеет), а в CI с провайдером без
// вызовов — сразу: тест `agent-http.test.js` ронялся, как только боевой кэш
// содержал стиль из его промта.
//
// ГРАНИЦА. Здесь проверяется именно откат: `cache_hit` не считается
// показанным пользователю. Всё остальное (что модель реально ответила) —
// по-прежнему блокирует откат, и это правильно.
//
// КОНТРАКТ РЕЖИМА. `runAgent` ждёт ИД режима (`mode?: string`), а не объект
// режима: при объекте `modeById` не находит режим и цикл молча уходит в
// «чат» — без инструментов, без нативного пути и без события о кэше. На
// этом спотыкался первый прогон теста: кэш находился, а `cache_hit` не
// приходил.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { completeChat, completeChatTools, streamChat } = vi.hoisted(() => ({
  completeChat: vi.fn(),
  completeChatTools: vi.fn(),
  streamChat: vi.fn(),
}));

// Роутер подменён: провайдер без вызовов инструментов (как Anthropic или
// мок-LLM в CI).
vi.mock('../../server/llm/router.js', () => ({ completeChat, completeChatTools, streamChat }));

const { writeConstantsCache } = await import('../../server/agent/research/constants.js');
const { runAgent } = await import('../../server/agent/loop.js');
const { MODES } = await import('../../server/agent/modes.js');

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

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'strudel-cache-fallback-'));
  cacheFile = join(tmpDir, 'style-constants.json');
  // Провайдер не умеет вызовы инструментов: цикл обязан откатиться.
  completeChatTools.mockRejectedValue(Object.assign(
    new Error('Провайдер не поддерживает нативные вызовы инструментов'),
    { code: 'TOOLS_UNSUPPORTED' },
  ));
  // Текстовый путь: план от «модели» — пустой, агент отвечает по правилам.
  completeChat.mockResolvedValue(JSON.stringify({
    mode: 'research',
    goal: 'Ответить по фактам',
    steps: [],
  }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

/** Собирает события цикла в массив. */
async function collect(prompt, modeId = MODES.research.id) {
  const events = [];
  for await (const event of runAgent({
    prompt,
    mode: modeId,
    env: { STYLE_CONSTANTS_CACHE: cacheFile },
  })) {
    events.push(event);
  }
  return events;
}

describe('откат на текстовый план при кэш-хите (D-172)', () => {
  it('агент отвечает, а не падает, когда провайдер не умеет вызовы', async () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const events = await collect('найди в интернете, что такое phonk drift');

    // Кэш-хит был — и он не помешал откату.
    expect(events.some((event) => event.type === 'cache_hit')).toBe(true);
    // Главное: цикл завершился ответом, а не ошибкой.
    const done = events.find((event) => event.type === 'done');
    expect(done).toBeTruthy();
    expect(typeof done.answer).toBe('string');
    expect(done.answer.length).toBeGreaterThan(0);
    // Отката не было «наполовину»: событие ошибки — это провал.
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('без кэша контракт тот же — кэш не меняет поведение агента', async () => {
    const events = await collect('найди в интернете, что такое phonk drift');
    expect(events.some((event) => event.type === 'cache_hit')).toBe(false);
    const done = events.find((event) => event.type === 'done');
    expect(done).toBeTruthy();
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('событие о кэше одно, а не по одному на путь', async () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const events = await collect('разбери стиль phonk drift и собери бит');
    const hits = events.filter((event) => event.type === 'cache_hit');
    expect(hits.length).toBe(1);
  });

  it('текстовый путь тоже показывает кэш-хит, а не молчит', async () => {
    // Режим «чат» — без инструментов: нативный путь не запускается, агент
    // сразу идёт по текстовому плану. Факт попадания в кэш пользователь
    // должен видеть и здесь (D-172).
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const events = await collect('сделай бит в стиле phonk drift', MODES.chat.id);
    const hit = events.find((event) => event.type === 'cache_hit');
    expect(hit).toBeTruthy();
    expect(hit.style).toBe('phonk drift');
    expect(hit.sources).toEqual(['https://example.test/phonk']);
    expect(hit.summary).toContain('уже исследован');
    expect(events.filter((event) => event.type === 'cache_hit').length).toBe(1);
  });

  it('промах по стилю кэш не трогает — события нет', async () => {
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const events = await collect('разбери стиль melodic techno', MODES.chat.id);
    expect(events.some((event) => event.type === 'cache_hit')).toBe(false);
    const done = events.find((event) => event.type === 'done');
    expect(done).toBeTruthy();
  });

  it('режим принимается и как объект — без тихого понижения до «чата»', async () => {
    // Регресс на молчаливую потерю режима: объект режима вместо id уводил
    // цикл в «чат» (инструментов нет, нативного пути нет, события о кэше
    // нет) — и запрос выглядел как поломка агента, а не как ошибка вызова.
    writeConstantsCache('phonk drift', CONSTANTS, cacheFile);
    const events = [];
    for await (const event of runAgent({
      prompt: 'найди в интернете, что такое phonk drift',
      mode: MODES.research,
      env: { STYLE_CONSTANTS_CACHE: cacheFile },
    })) {
      events.push(event);
    }
    const done = events.find((event) => event.type === 'done');
    expect(done).toBeTruthy();
    expect(done.mode).toBe('research');
  });
});

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});
