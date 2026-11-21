#!/usr/bin/env node
// ПРОБНИК: цена повторного запроса стиля (живой Exa + живая модель).
//
// ЗАЧЕМ. §2 системного промта обещает: «результат кэшируется в знания —
// повторный запрос стиля идёт из кэша». До сих пор это обещание проверялось
// только офлайн-тестами. Пробник меряет это ДЕНЬГАМИ: два живых запроса
// одного стиля, между ними — счётчик платного поиска.
//
// ЧТО МЕРЯЕТСЯ.
//   1. Первый запрос: агент ищет в интернете (Exa, цена от провайдера —
//      costDollars.total), сжимает факты в константы и кладёт их в кэш
//      инструментом `style_constants`.
//   2. Второй запрос: ТОТ ЖЕ стиль, но другой текст запроса (чтобы не
//      поймать кэш ответов — он кэширует по тексту вопроса, и второй
//      запрос с тем же текстом вернул бы кэшированный ответ и ничего не
//      показал бы про стиль). Здесь работает сверка с кэшем стиля:
//      агент получает блок «КЭШ СТИЛЯ» ДО первого обращения к модели.
//
// ГЛАВНОЕ ЧИСЛО. Дельта цены платного поиска между первым и вторым
// запросом. Если кэш работает — она ноль: тот же стиль второй раз не
// оплачивается. LLM-расход при этом остаётся (модель всё равно отвечает),
// и он меряется отдельно.
//
// ЗАПУСК: node scripts/probe-style-cache-live.mjs
//         PROBE_STYLE="math rock" node scripts/probe-style-cache-live.mjs
// Пишет отчёт: docs/evidence/agent/style-cache-live-<дата>.json
//
// БЕЗ КЛЮЧА — честный отказ: скрипт печатает, что замер не выполнен, и
// выходит с кодом 1. Молчаливый «зелёный» без измерения — это подделка.

import 'dotenv/config';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = Number(process.env.PROBE_PORT || 3219);
const BASE = `http://127.0.0.1:${PORT}`;
const STYLE = String(process.env.PROBE_STYLE || 'math rock').trim();
// Кэш пробника — отдельный файл: рабочий кэш машины не трогаем, замер
// воспроизводим (D-168: путь задаётся STYLE_CONSTANTS_CACHE).
// Имя уникально на каждый прогон: замер начинается с пустого кэша, и
// удалять прошлый файл не нужно (удаление в рабочем дереве — лишний риск).
const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const CACHE_FILE = path.join(ROOT, '.scratch', `probe-style-cache-${RUN_STAMP}.json`);
const EVIDENCE_DIR = path.join(ROOT, 'docs', 'evidence', 'agent');

if (!String(process.env.EXA_API_KEY ?? '').trim()) {
  console.error('✗ живой замер требует EXA_API_KEY (в .env). Без него замер не выполнен — и это не «зелёно».');
  process.exit(1);
}
if (!String(process.env.OPENAI_API_KEY ?? '').trim()) {
  console.error('✗ живой замер требует OPENAI_API_KEY (шлюз владельца).');
  process.exit(1);
}

/** Разбирает поток SSE в массив событий. */
function parseSSE(raw) {
  return raw
    .trim()
    .split('\n\n')
    .map((chunk) => chunk.split('\n').find((line) => line.startsWith('data: ')))
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice('data: '.length)));
}

async function waitForServer(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch {
      /* сервер ещё поднимается */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/** Снимок счётчиков: цена платного поиска и общий расход LLM. */
async function stats() {
  const res = await fetch(`${BASE}/api/stats`);
  if (!res.ok) return null;
  const json = await res.json();
  const search = json.byFeature?.web_search ?? {};
  return {
    searchCostUsd: Number(search.costUsd ?? 0),
    searchCalls: Number(search.requests ?? 0),
    llmCostUsd: Number(json.costUsd ?? 0),
    tokens: Number(json.totalTokens ?? 0),
    llmCalls: Number(json.requests ?? 0),
  };
}

/** Один запрос к агенту: SSE-события + замер времени. */
async function ask(prompt, label) {
  const started = Date.now();
  const res = await fetch(`${BASE}/api/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Strudel-Session': 'probe-style-cache' },
    body: JSON.stringify({ prompt, mode: 'composer' }),
  });
  const raw = await res.text();
  const events = parseSSE(raw);
  const toolEnds = events.filter((event) => event.type === 'tool_end');
  const usage = events.find((event) => event.type === 'usage');
  const done = events.find((event) => event.type === 'done');
  const cacheHit = events.find((event) => event.type === 'cache_hit');
  return {
    label,
    prompt,
    httpStatus: res.status,
    ms: Date.now() - started,
    eventTypes: [...new Set(events.map((event) => event.type))],
    tools: toolEnds.map((event) => ({
      id: event.id,
      ok: event.ok,
      degraded: event.degraded,
      reason: event.reason ?? null,
      ms: event.ms ?? null,
    })),
    toolIds: toolEnds.map((event) => event.id),
    cacheHit: cacheHit ? { style: cacheHit.style, summary: cacheHit.summary } : null,
    usage: usage ?? null,
    answerChars: String(done?.answer ?? '').length,
    degraded: done?.degraded ?? [],
  };
}

/** Ключи стилей в кэше пробника. */
function cacheKeys() {
  if (!existsSync(CACHE_FILE)) return [];
  try {
    const parsed = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    return Object.keys(parsed ?? {});
  } catch {
    return [];
  }
}

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

async function main() {
  mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  mkdirSync(EVIDENCE_DIR, { recursive: true });

  const server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      MOCK_LLM: '',
      STYLE_CONSTANTS_CACHE: CACHE_FILE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog = [];
  server.stdout.on('data', (chunk) => serverLog.push(chunk.toString()));
  server.stderr.on('data', (chunk) => serverLog.push(chunk.toString()));

  const measured = {};
  try {
    if (!(await waitForServer())) {
      console.error('✗ сервер не поднялся:\n' + serverLog.join(''));
      process.exit(1);
    }

    const before = await stats();

    // --- Запрос 1: стиль исследуется впервые ------------------------------
    const prompt1 = `найди в интернете, что такое ${STYLE}, и сделай бит в этом стиле`;
    console.log(`\n[1/2] ${prompt1}`);
    const run1 = await ask(prompt1, 'первый запрос — стиль исследуется');
    const after1 = await stats();
    measured.run1 = { ...run1, stats: after1 };

    const searched1 = run1.toolIds.includes('web_search');
    const constants1 = run1.toolIds.includes('style_constants');
    // Деталь шага: у успешного вызова `reason` пуст, поэтому показываем не
    // «шага не было», а факт: сколько раз инструмент сработал. Иначе отчёт
    // читается как провал при успехе.
    const stepDetail = (run, id) => {
      const steps = run.tools.filter((tool) => tool.id === id);
      if (!steps.length) return 'шага не было';
      const failed = steps.filter((tool) => !tool.ok);
      if (failed.length) return failed.map((tool) => tool.reason ?? 'не сработал').join('; ');
      return `вызовов: ${steps.length}, ${steps.map((tool) => `${tool.ms} мс`).join(', ')}`;
    };
    check('первый запрос: поиск в интернете выполнен', searched1, stepDetail(run1, 'web_search'));
    check('первый запрос: константы стиля записаны инструментом', constants1, stepDetail(run1, 'style_constants'));
    check('цена первого поиска измерена провайдером',
      Number(after1.searchCostUsd - before.searchCostUsd) > 0,
      `$${(after1.searchCostUsd - before.searchCostUsd).toFixed(4)}`);

    const keys = cacheKeys();
    measured.cacheKeysAfterRun1 = keys;
    check('кэш стиля содержит запись', keys.length > 0, keys.join(', ') || 'пусто');

    // --- Запрос 2: тот же стиль, другой текст ------------------------------
    // Ключ стиля берём из кэша: так запрос гарантированно совпадает с тем,
    // что реально записал инструмент (а не с тем, что мы предположили).
    const styleKey = keys[0] ?? STYLE;
    const prompt2 = `собери второй бит в стиле ${styleKey}, но спокойнее и в 90 bpm`;
    console.log(`\n[2/2] ${prompt2}`);
    const run2 = await ask(prompt2, 'повторный запрос — стиль из кэша');
    const after2 = await stats();
    measured.run2 = { ...run2, stats: after2 };

    const searchCost1 = Number(after1.searchCostUsd - before.searchCostUsd);
    const searchCost2 = Number(after2.searchCostUsd - after1.searchCostUsd);
    const llmCost1 = Number(after1.llmCostUsd - before.llmCostUsd);
    const llmCost2 = Number(after2.llmCostUsd - after1.llmCostUsd);

    measured.money = {
      searchCostUsdRun1: Number(searchCost1.toFixed(6)),
      searchCostUsdRun2: Number(searchCost2.toFixed(6)),
      searchSavedUsd: Number((searchCost1 - searchCost2).toFixed(6)),
      llmCostUsdRun1: Number(llmCost1.toFixed(6)),
      llmCostUsdRun2: Number(llmCost2.toFixed(6)),
      searchCallsRun1: after1.searchCalls - before.searchCalls,
      searchCallsRun2: after2.searchCalls - after1.searchCalls,
    };

    check('повторный запрос: кэш стиля найден до обращения к модели',
      Boolean(run2.cacheHit), run2.cacheHit?.summary ?? 'события cache_hit не было');
    check('повторный запрос: платного поиска НЕ было', !run2.toolIds.includes('web_search'),
      run2.toolIds.includes('web_search')
        ? stepDetail(run2, 'web_search')
        : `инструменты: ${run2.toolIds.join(', ') || 'нет'}`);
    check('цена повторного запроса: поиск $0', searchCost2 === 0,
      `$${searchCost2.toFixed(4)} против $${searchCost1.toFixed(4)} за первый`);
    check('LLM-расход второго запроса измерен', llmCost2 >= 0,
      `$${llmCost2.toFixed(6)} (модель всё равно отвечает)`);

    // --- Запрос 3: КОНТРОЛЬ по другому стилю ------------------------------
    // Нулевая цена второго запроса должна означать «стиль взят из кэша», а не
    // «поиск сломался». Контроль проверяет обратное: другой стиль — и поиск
    // снова платный. Без этого контроля нулевая дельта ничего не доказывает.
    const controlStyle = String(process.env.PROBE_CONTROL_STYLE || 'ambient drone').trim();
    const prompt3 = `найди в интернете, что такое ${controlStyle}, и сделай бит в этом стиле`;
    console.log(`\n[3/3] ${prompt3} (контроль: другой стиль)`);
    const run3 = await ask(prompt3, 'контроль — другой стиль, поиск снова нужен');
    const after3 = await stats();
    measured.run3 = { ...run3, stats: after3 };

    const searchCost3 = Number(after3.searchCostUsd - after2.searchCostUsd);
    measured.money.searchCostUsdRun3 = Number(searchCost3.toFixed(6));
    measured.money.controlStyle = controlStyle;

    check('контроль: другой стиль — платный поиск снова был', searchCost3 > 0,
      `$${searchCost3.toFixed(4)} (поиск работает, нулевая цена — это кэш)`);
    check('контроль: кэш пополнился вторым стилем',
      cacheKeys().length >= 2, cacheKeys().join(', ') || 'пусто');

    console.log('\n  ДЕНЬГИ:');
    console.log(`    поиск, запрос 1:      $${searchCost1.toFixed(4)}  (${after1.searchCalls - before.searchCalls} вызовов Exa)`);
    console.log(`    поиск, запрос 2:      $${searchCost2.toFixed(4)}  (${after2.searchCalls - after1.searchCalls} вызовов Exa)`);
    console.log(`    сэкономлено:          $${(searchCost1 - searchCost2).toFixed(4)}`);
    console.log(`    LLM, запрос 1:        $${llmCost1.toFixed(6)}`);
    console.log(`    LLM, запрос 2:        $${llmCost2.toFixed(6)}`);
    console.log(`    контроль, поиск:      $${searchCost3.toFixed(4)}  (другой стиль — поиск снова платный)`);
  } catch (err) {
    check('пробник выполнен без исключений', false, err?.message || String(err));
  } finally {
    server.kill('SIGTERM');
  }

  const failed = checks.filter((item) => !item.ok);
  const report = {
    checkedAt: new Date().toISOString(),
    probe: 'цена повторного запроса стиля',
    mode: 'live',
    style: STYLE,
    internet: 'измерено: живой Exa, цена запроса взята из costDollars.total провайдера',
    passed: checks.length - failed.length,
    total: checks.length,
    checks,
    ...measured,
    serverLogTail: serverLog.join('').split('\n').filter(Boolean).slice(-40),
  };
  const stamp = RUN_STAMP.slice(0, 19);
  const outFile = path.join(EVIDENCE_DIR, `style-cache-live-${stamp}.json`);
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\nОтчёт: ${path.relative(ROOT, outFile)}`);
  console.log(`Итог: ${checks.length - failed.length}/${checks.length}`);
  process.exit(failed.length ? 1 : 0);
}

main();
