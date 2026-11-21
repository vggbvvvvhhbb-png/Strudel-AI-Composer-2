// Демо-эндпоинт оценки звука: /api/moss/health и /api/moss/analyze.
//
// Проверяем три вещи, которые важнее всего:
//   1. маршрут честно отвечает 503, если сервис MOSS на машине не отвечает;
//   2. путь из тела запроса не даёт прочитать произвольный файл;
//   3. ответ маршрута помечает оценку как оценку (measured: false), а не
//      как измерение.
//
// Сервис MOSS в тесте — настоящий HTTP-сервер с теми же ответами, что
// отдаёт локальный сервис (client.js от него не отличается).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { once } from 'node:events';

let moss;
let server;
let base;

beforeAll(async () => {
  moss = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const route = req.url.split('?')[0];
      const payload = route === '/health'
        ? { status: 'ready', model: 'MOSS-Audio-4B (тест)', device: 'test', vram_alloc_mb: 3712.7 }
        : {
            ok: true,
            // Модель отвечает JSON (D-176): семантика без чисел.
            text: JSON.stringify({
              mix_issues: ['muddy low end', 'harsh highs'],
              instruments: ['kick', 'bass', 'pad'],
              mood: 'dark',
              strengths: ['punchy kick'],
            }),
            audio_seconds: 4,
            new_tokens: 30,
            elapsed_s: 2.1,
            tokens_per_s: 14.3,
          };
      const body = JSON.stringify(payload);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise((resolve) => moss.listen(0, '127.0.0.1', resolve));
  process.env.MOSS_URL = `http://127.0.0.1:${moss.address().port}`;

  // Маршрут читает адрес сервиса при загрузке — импортируем после установки.
  const { default: router } = await import('../../server/routes/moss.js');
  const app = express();
  app.use(express.json());
  app.use(router);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => moss.close(resolve));
});

describe('маршрут оценки звука', () => {
  it('health отвечает, когда сервис жив', async () => {
    const res = await fetch(`${base}/api/moss/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.available).toBe(true);
    expect(body.status).toBe('ready');
  });

  it('демо-трек оценивается и ответ помечен как оценка, а не измерение', async () => {
    const res = await fetch(`${base}/api/moss/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ demo: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.available).toBe(true);
    expect(body.measured).toBe(false);
    expect(body.assessment.text).toMatch(/mix_issues/);
    expect(body.assessment.measured).toBe(false);
    expect(body.assessment.source).toBe('moss-audio-4b-instruct');
    // Семантика разобрана: список проблем доступен циклу рефайна.
    expect(body.assessment.semantic.mix_issues).toContain('muddy low end');
    // Числа темпа и тона в оценке нет (D-176): модель их не измеряет.
    expect(body.assessment.estimates.tempo_bpm).toBeUndefined();
    expect(body.assessment.estimates.key).toBeUndefined();
  });

  it('путь вне разрешённых корней отклоняется', async () => {
    const res = await fetch(`${base}/api/moss/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:/Windows/System32/drivers/etc/hosts' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/не разрешён/);
  });

  it('подъём по каталогу (..) тоже отклоняется', async () => {
    const res = await fetch(`${base}/api/moss/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'public/demo/../../package.json' }),
    });
    expect(res.status).toBe(400);
  });

  it('сервис не отвечает — 503 с причиной, а не «оценка отсутствует» в 200', async () => {
    // Гасим сервис: дальше маршрут обязан честно сказать, что оценки нет.
    await new Promise((resolve) => moss.close(resolve));
    const health = await fetch(`${base}/api/moss/health`);
    expect(health.status).toBe(503);
    expect((await health.json()).available).toBe(false);

    const analyze = await fetch(`${base}/api/moss/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ demo: true }),
    });
    expect(analyze.status).toBe(503);
    expect((await analyze.json()).available).toBe(false);
  });
});
