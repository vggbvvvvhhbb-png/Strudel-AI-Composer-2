#!/usr/bin/env node
// Проба на «эхо промта»: различает ли MOSS-Audio аудио вообще.
//
// ЗАЧЕМ. В стенде точности (scripts/moss-ground-truth.mjs) модель ответила
// ОДИНАКОВЫМ текстом на шесть разных треков (чистый + пять вариантов с
// измеренными дефектами). Возможны две причины, и их надо различить:
//   а) модель эхом повторяет слова промта и не слушает;
//   (б) модель слушает, но не различает эти дефекты.
//
// Проба: на сервис уходят ЗАВЕДОМО РАЗНЫЕ сигналы — белый шум, чистый
// синус 1 кГц, тишина с щелчком и настоящий трек. Если ответы совпадают
// (и совпадают с формулировками из промта) — это эхо. Если различаются —
// модель слышит, и вопрос в другом (чувствительность к дефектам).
//
// ЗАПУСК: node scripts/moss-echo-probe.mjs
// Результат: docs/evidence/moss/echo-probe.json

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeWav, encodeWav } from '../src/core/wav.js';
import { mossAnalyzeBytes } from '../server/deepdive/moss/client.js';
import { normalizeAssessment, MUSIC_ANALYSIS_PROMPT } from '../server/deepdive/moss/assessment.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_FILE = path.join(ROOT, 'docs', 'evidence', 'moss', 'echo-probe.json');
const SR = 16000;

/** Белый шум. */
function noise(seconds) {
  const out = new Float64Array(Math.round(SR * seconds));
  for (let i = 0; i < out.length; i += 1) out[i] = Math.random() * 2 - 1;
  return [out];
}

/** Чистый синус. */
function sine(freq, seconds) {
  const out = new Float64Array(Math.round(SR * seconds));
  for (let i = 0; i < out.length; i += 1) out[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / SR);
  return [out];
}

/** Тишина с одиночным щелчком в начале. */
function click(seconds) {
  const out = new Float64Array(Math.round(SR * seconds));
  out[100] = 0.9;
  return [out];
}

/** Настоящий трек проекта (если собран). */
async function projectTrack() {
  try {
    const raw = await readFile(path.join(ROOT, '.scratch', 'moss-ground-truth', 'source-clean.wav'));
    const wav = decodeWav(new Uint8Array(raw));
    return wav.channels.map((channel) => Float64Array.from(channel));
  } catch {
    return null;
  }
}

const signals = [
  { id: 'white-noise', title: 'белый шум 10 с', channels: noise(10) },
  { id: 'sine-1k', title: 'синус 1 кГц 10 с', channels: sine(1000, 10) },
  { id: 'click', title: 'тишина с щелчком 10 с', channels: click(10) },
];

const track = await projectTrack();
if (track) signals.push({ id: 'project-track', title: 'настоящий трек проекта', channels: track });

const results = [];
for (const signal of signals) {
  const wav = Buffer.from(encodeWav(signal.channels, SR));
  const started = Date.now();
  const raw = await mossAnalyzeBytes(wav, {
    prompt: MUSIC_ANALYSIS_PROMPT,
    maxNewTokens: 256,
    baseUrl: process.env.MOSS_URL || 'http://127.0.0.1:8011',
    timeoutMs: 180000,
  });
  const assessment = normalizeAssessment(raw, { role: 'echo-probe', format: 'json' });
  const item = {
    id: signal.id,
    title: signal.title,
    elapsed_s: Number(((Date.now() - started) / 1000).toFixed(1)),
    text: assessment.text ?? '',
    mix_issues: assessment.semantic?.mix_issues ?? [],
    audio_seconds: raw?.audio_seconds ?? null,
    new_tokens: raw?.new_tokens ?? null,
    tokens_per_s: raw?.tokens_per_s ?? null,
  };
  results.push(item);
  console.log(`\n=== ${item.id} (${item.title}) — ${item.elapsed_s} с, аудио ${item.audio_seconds} с`);
  console.log(`    issues: ${item.mix_issues.join(' | ') || '—'}`);
  console.log(`    text: ${item.text.replace(/\r?\n/g, ' ').slice(0, 300)}`);
}

// Один и тот же текст на разные сигналы = эхо промта.
const texts = new Set(results.map((item) => item.text));
const issueSets = new Set(results.map((item) => item.mix_issues.join(' | ')));
const verdict = texts.size === 1
  ? 'ЭХО: все сигналы получили один и тот же ответ — модель не различает аудио'
  : (issueSets.size === 1
    ? 'Смешанно: тексты различаются, но список mix_issues одинаков'
    : 'Различает: ответы на разные сигналы различаются');

console.log(`\n────────── ИТОГ ──────────`);
console.log(`Уникальных текстов: ${texts.size} из ${results.length}; уникальных наборов mix_issues: ${issueSets.size}`);
console.log(`Вердикт: ${verdict}`);

await mkdir(path.dirname(OUT_FILE), { recursive: true });
await writeFile(OUT_FILE, `${JSON.stringify({
  generated_by: 'scripts/moss-echo-probe.mjs',
  prompt: MUSIC_ANALYSIS_PROMPT,
  unique_texts: texts.size,
  unique_issue_sets: issueSets.size,
  verdict,
  signals: results,
}, null, 2)}\n`, 'utf8');
console.log(`Отчёт: ${path.relative(ROOT, OUT_FILE)}`);
