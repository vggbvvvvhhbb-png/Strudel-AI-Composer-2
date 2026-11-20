#!/usr/bin/env node
// Пробник приёмки звука в контуре агента (D-173).
//
// ЧТО МЕРАЕТ. Стоимость и результат честной приёмки, которую агент может
// выполнить сам: рендер кода трека на сервере → мастер-цепь студии →
// метрики → проверки `runAudioQa`.
//
// ЗАЧЕМ ПРОБНИК, А НЕ ТЕСТ. Тест работает с подставным рендером (без
// браузера) — он проверяет логику. Пробник проверяет другое: сколько стоит
// настоящий рендер и что агент увидит в приёмке реального трека.
//
// ЗАПУСК: node scripts/probe-agent-acceptance.mjs [--bars 16] [--runs 2]

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { specFromPlan } from '../src/music/expand.js';
import { compileTrackSpec } from '../server/music/compiler/index.js';
import { acceptTrack, summarizeAcceptance } from '../server/agent/audio/acceptance.js';
import { runTool } from '../server/agent/tools.js';
import { closeRenderWorker } from '../server/deepdive/render/pool.js';

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : Number(args[index + 1]);
};
const bars = argOf('bars', 16);
const runs = argOf('runs', 2);

// Трек как его собирает агент: план → спека → код.
const plan = {
  style: 'trap',
  key: 'Fmin',
  bpm: 140,
  sections: [
    { name: 'intro', bars: 4, energy: 0.4, harmony: 'Fm' },
    { name: 'verse', bars: 4, energy: 0.65, harmony: 'Fm Db' },
    { name: 'drop', bars: 8, energy: 0.95, harmony: 'Fm Db Ab Eb' },
  ],
  groups: [
    { group: 'drums', role: 'kick', count: 1 },
    { group: 'drums', role: 'snare', count: 1 },
    { group: 'drums', role: 'hats', count: 2 },
    { group: 'bass', role: 'bass', count: 2 },
    { group: 'keys', role: 'piano', count: 2 },
    { group: 'pads', role: 'pad', count: 2 },
    { group: 'lead', role: 'lead', count: 1 },
    { group: 'perc', role: 'perc', count: 2 },
  ],
};

const { spec: rawSpec, report } = specFromPlan(plan);
const code = compileTrackSpec(rawSpec);
const parts = Object.keys(rawSpec?.parts?.roles ?? {}).length;

console.log('=== Пробник приёмки звука в агенте ===');
console.log(`Трек: ${parts} дорожек, стиль ${rawSpec?.meta?.style}, ${rawSpec?.meta?.bpm} BPM`);
console.log(`Рендер: ${bars} такт(ов), прогонов: ${runs}`);

const startedAt = Date.now();
let acceptance = null;
let error = null;
try {
  acceptance = await acceptTrack({ code, bars, bpm: rawSpec?.meta?.bpm ?? null, runs });
} catch (err) {
  error = err;
}
const wallMs = Date.now() - startedAt;

if (error) {
  console.error(`\nПРИЁМКА НЕ ВЫПОЛНЕНА: ${error?.message || error}`);
} else {
  console.log('\n--- Результат приёмки ---');
  console.log(summarizeAcceptance(acceptance));
  console.log(`\nВсего: ${(wallMs / 1000).toFixed(1)} с`);
}

// Второй заход — через сам инструмент агента: спека в контексте сессии →
// компиляция → рендер → приёмка. Так проверяется не только модуль, но и
// проводка в инструменте (агент видит спеку, а не готовый код).
let toolResult = null;
let toolError = null;
try {
  toolResult = await runTool('audio_acceptance', { bars, runs }, {
    env: {},
    currentSpec: rawSpec,
  });
  if (!toolResult?.ok) toolError = new Error(toolResult?.reason || 'инструмент не сработал');
} catch (err) {
  toolError = err;
}

if (toolError) {
  console.error(`\nИНСТРУМЕНТ НЕ СРАБОТАЛ: ${toolError?.message || toolError}`);
} else {
  const a = toolResult.acceptance ?? {};
  console.log('\n--- Инструмент агента ---');
  console.log(`ошибки приёмки: ${(a.errorCodes ?? []).join(', ') || 'нет'}; `
    + `предупреждения: ${(a.warningCodes ?? []).join(', ') || 'нет'}; `
    + `прошло: ${a.passed ? 'да' : 'нет'}`);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.join('docs', 'evidence', 'agent');
mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, `acceptance-${stamp}.json`);
writeFileSync(outPath, `${JSON.stringify({
  checkedAt: new Date().toISOString(),
  bars,
  runs,
  parts,
  bpm: rawSpec?.meta?.bpm ?? null,
  style: rawSpec?.meta?.style ?? null,
  budgetOk: report?.budgetOk ?? null,
  wallMs,
  toolError: toolError ? String(toolError?.message || toolError) : null,
  toolResult: toolResult ? {
    passed: toolResult.passed ?? null,
    errorCodes: toolResult.qaErrorCodes ?? [],
    warningCodes: toolResult.qaWarningCodes ?? [],
    summary: toolResult.summary ?? null,
  } : null,
  error: error ? String(error?.message || error) : null,
  acceptance,
}, null, 2)}\n`, 'utf8');
console.log(`Отчёт: ${outPath}`);

await closeRenderWorker();
process.exit(error ? 1 : 0);
