// Стресс-тест сервиса MOSS-Audio: длинный трек, нестандартные форматы,
// конкурентные запросы.
//
// ЗАЧЕМ. Обычный прогон показывает, что сервис работает на типовом файле.
// Стресс показывает, что он ПРЕДСКАЗУЕМ на границах: длинный трек (это
// время и VRAM), 48 кГц и моно (формат), битый файл (ошибка вместо
// трейса Python), два запроса одновременно (очередь или отказ, но не OOM).
//
// ЧТО СЧИТАЕТСЯ. Каждый случай даёт строку в отчёте: код ответа, код
// ошибки, время, VRAM до и после. Отдельные случаи не роняют прогон —
// необработанный сбой здесь и есть находка.
//
// ЗАПУСК.
//   node scripts/moss-stress.mjs --out docs/evidence/moss/stress.json

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeWav } from '../src/core/wav.js';
import { createRenderWorker } from '../server/deepdive/render/render-worker.mjs';
import { compileTrackSpec } from '../server/music/compiler/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const API = process.env.MOSS_API_URL || `http://127.0.0.1:${process.env.PORT || 3001}`;
const WORKSPACE = process.env.DD_WORKSPACE_DIR || path.join(os.tmpdir(), 'strudel-deepdive');

async function postAnalyze(body, { timeoutMs = 180000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(`${API}/api/moss/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { raw: text.slice(0, 200) };
    }
    return {
      status: response.status,
      payload,
      wall_s: Number(((Date.now() - started) / 1000).toFixed(2)),
      aborted: false,
    };
  } catch (err) {
    return {
      status: null,
      payload: { error: err?.message || String(err) },
      wall_s: Number(((Date.now() - started) / 1000).toFixed(2)),
      aborted: err?.name === 'AbortError',
    };
  }
}

async function health() {
  try {
    const response = await fetch(`${API}/api/moss/health`);
    const body = await response.json();
    return {
      available: Boolean(body?.available),
      vram_alloc_mb: body?.vram_alloc_mb ?? null,
      vram_peak_mb: body?.vram_peak_mb ?? null,
      requests: body?.requests ?? null,
      errors: body?.errors ?? null,
      pending: body?.pending ?? null,
    };
  } catch (err) {
    return { available: false, reason: err?.message || String(err) };
  }
}

/** WAV нужного формата: 48 кГц, моно. */
function makeWav(file, { sampleRate, channels, seconds = 4, freq = 220 }) {
  const frames = Math.round(sampleRate * seconds);
  const data = [];
  for (let channel = 0; channel < channels; channel += 1) {
    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      out[i] = 0.35 * Math.sin((2 * Math.PI * freq * i) / sampleRate);
    }
    data.push(out);
  }
  // encodeWav отдаёт ArrayBuffer, а writeFileSync ждёт Buffer.
  writeFileSync(file, Buffer.from(encodeWav(data, sampleRate)));
  return file;
}

async function main() {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf('--out');
  const outFile = outIndex >= 0 ? args[outIndex + 1] : 'docs/evidence/moss/stress.json';

  mkdirSync(WORKSPACE, { recursive: true });
  const cases = [];

  // --- Случай 1: длинный трек (> 60 с) -------------------------------------
  const worker = await createRenderWorker();
  let longPath = null;
  try {
    const spec = {
      meta: { style: 'trap', bpm: 92, key: 'Cmin', schemaVersion: '0.1' },
      structure: { sections: [{ name: 'intro', cycles: 24, energy: 0.5, harmony: 'Cmin' }] },
      parts: {
        roles: {
          kick: {
            activeIn: ['intro'],
            pattern: 'bd',
            sound: 's',
            sections: { intro: { groups: [{ sample: 'bd', steps: [0, 4, 8, 12], gain: 0.95 }] } },
          },
          bass: {
            activeIn: ['intro'],
            pattern: 'c2 ~ c2 ~',
            sound: 'sine',
            transpose: 0,
            sections: { intro: { pattern: 'c2 ~ c2 ~' } },
          },
        },
      },
      reasoning: 'стресс: длинный трек',
    };
    // 48 тактов при 92 BPM = 125 с.
    const result = await worker.render({
      code: compileTrackSpec(spec),
      fromCycle: 0,
      toCycle: 48,
      cps: 92 / 240,
      wantWav: true,
      wantEvents: false,
    });
    longPath = path.join(WORKSPACE, 'длинный трек 125 секунд.wav');
    writeFileSync(longPath, result.wav);
  } finally {
    await worker.close();
  }
  const beforeLong = await health();
  const longResult = await postAnalyze({ path: longPath });
  const afterLong = await health();
  cases.push({
    id: 'long-track',
    title: 'трек длиннее 60 с',
    input: longPath,
    status: longResult.status,
    code: longResult.payload?.code ?? null,
    error: longResult.payload?.error ?? null,
    available: Boolean(longResult.payload?.assessment?.available),
    wall_s: longResult.wall_s,
    vram_before_mb: beforeLong.vram_alloc_mb ?? null,
    vram_after_mb: afterLong.vram_alloc_mb ?? null,
    vram_peak_mb: afterLong.vram_peak_mb ?? null,
    verdict: longResult.status === 200 && longResult.payload?.assessment?.available
      ? 'длинный трек разобран, таймаут не сработал'
      : 'длинный трек не разобран — см. код и ошибку',
  });
  console.log(`  длинный трек: ${longResult.status}, ${longResult.wall_s} с, VRAM ${beforeLong.vram_alloc_mb} → ${afterLong.vram_alloc_mb} МБ`);

  // --- Случай 2: 48 кГц и моно ---------------------------------------------
  for (const variant of [
    { id: 'rate-48k', file: 'стресс 48kHz.wav', sampleRate: 48000, channels: 2 },
    { id: 'mono-44k', file: 'стресс моно.wav', sampleRate: 44100, channels: 1 },
  ]) {
    const file = path.join(WORKSPACE, variant.file);
    makeWav(file, { sampleRate: variant.sampleRate, channels: variant.channels });
    const result = await postAnalyze({ path: file });
    cases.push({
      id: variant.id,
      title: `${variant.sampleRate / 1000} кГц, каналов: ${variant.channels}`,
      input: file,
      status: result.status,
      code: result.payload?.code ?? null,
      error: result.payload?.error ?? null,
      available: Boolean(result.payload?.assessment?.available),
      wall_s: result.wall_s,
      verdict: result.status === 200 && result.payload?.assessment?.available
        ? 'формат принят сервисом (передискретизация/сведение каналов)'
        : `отказ с кодом ${result.payload?.code ?? 'без кода'}`,
    });
    console.log(`  ${variant.id}: ${result.status}, ${result.wall_s} с, ${cases[cases.length - 1].verdict}`);
  }

  // --- Случай 3: битый файл (не аудио) --------------------------------------
  const broken = path.join(WORKSPACE, 'битый файл.wav');
  writeFileSync(broken, Buffer.from('это не wav, это текст', 'utf8'));
  const brokenResult = await postAnalyze({ path: broken });
  cases.push({
    id: 'broken-file',
    title: 'файл не является аудио',
    input: broken,
    status: brokenResult.status,
    code: brokenResult.payload?.code ?? null,
    error: brokenResult.payload?.error ?? null,
    available: Boolean(brokenResult.payload?.assessment?.available),
    wall_s: brokenResult.wall_s,
    verdict: brokenResult.payload?.code === 'moss-audio-format-error'
      ? 'понятный код ошибки формата, а не трейс Python'
      : `неожиданный отказ: ${brokenResult.status} ${brokenResult.payload?.code ?? ''}`,
  });
  console.log(`  битый файл: ${brokenResult.status}, код ${brokenResult.payload?.code ?? '—'}`);

  // --- Случай 4: два запроса одновременно ----------------------------------
  const beforeConcurrent = await health();
  const [first, second] = await Promise.all([
    postAnalyze({ path: longPath }),
    postAnalyze({ path: longPath }),
  ]);
  const afterConcurrent = await health();
  cases.push({
    id: 'concurrent',
    title: 'два запроса одновременно',
    status_first: first.status,
    status_second: second.status,
    code_first: first.payload?.code ?? null,
    code_second: second.payload?.code ?? null,
    wall_first_s: first.wall_s,
    wall_second_s: second.wall_s,
    available_first: Boolean(first.payload?.assessment?.available),
    available_second: Boolean(second.payload?.assessment?.available),
    vram_before_mb: beforeConcurrent.vram_alloc_mb ?? null,
    vram_after_mb: afterConcurrent.vram_alloc_mb ?? null,
    vram_peak_mb: afterConcurrent.vram_peak_mb ?? null,
    service_errors: afterConcurrent.errors ?? null,
    verdict: first.status === 200 && second.status === 200
      ? 'оба выполнены: запросы выстроились в очередь, сервис не упал'
      : `не оба выполнены: ${first.status}/${second.status} (коды ${first.payload?.code ?? '—'}/${second.payload?.code ?? '—'})`,
  });
  console.log(`  конкуренция: ${first.status} (${first.wall_s} с) и ${second.status} (${second.wall_s} с)`);

  const report = {
    generated_at: new Date().toISOString(),
    what: 'стресс-тест сервиса MOSS-Audio: границы формата, времени и VRAM',
    api: API,
    service_after: await health(),
    cases,
  };
  const target = path.resolve(ROOT, outFile);
  if (!existsSync(path.dirname(target))) mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('\nИТОГ');
  for (const item of cases) {
    console.log(`  ${item.id}: ${item.verdict}`);
  }
  console.log(`\nОтчёт: ${path.relative(ROOT, target)}`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
