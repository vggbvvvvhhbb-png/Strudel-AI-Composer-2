// Локальный демо-эндпоинт MOSS-Audio: трек → текстовая оценка.
//
// ЗАЧЕМ. До сих пор качество трека измерялось числами DSP (темп, громкость,
// спектр). Эти числа не отвечают на вопрос «как это звучит». MOSS-Audio —
// аудио-языковая модель: она слушает трек и отвечает текстом. Этот маршрут
// — самый коротший путь от файла до такой оценки.
//
// ЧЕСТНОСТЬ. Оценка MOSS — это ОЦЕНКА МОДЕЛИ, а не измерение (см.
// server/deepdive/moss/assessment.js). В ответе это помечено явно:
// `measured: false`. Если сервис не поднят — 503 с причиной, а не
// «оценка отсутствует» в 200: молчаливый успех означал бы, что трек
// кого-то послушали.
//
// ГРАНИЦА ФАЙЛОВ. Путь принимается не от кого угодно: только внутри
// разрешённых корней (рабочий каталог разбора, демо-аудио, фикстуры).
// Иначе это был бы способ читать произвольные файлы машины через сервер.
//
// Эндпоинты:
//   GET  /api/moss/health   — состояние сервиса на машине владельца;
//   POST /api/moss/analyze  — оценка трека (путь / демо / задача разбора).

import express from 'express';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { guardedAssess, guardedHealth } from '../deepdive/moss/service.js';
import { MUSIC_ANALYSIS_PROMPT } from '../deepdive/moss/assessment.js';

const router = express.Router();

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../..');

// Каталоги, из которых сервер готов отдать аудио на разбор. Всё остальное
// — запрещено: путь приходит из тела запроса, то есть из сети.
//
// ВНИМАНИЕ: корни НЕ фильтруются по существованию. Рабочий каталог
// разбора создаётся пайплайном при первом разборе, и на старте сервера его
// может не быть — раньше из-за этого весь каталог выпадал из белого
// списка, и файлы разбора отдавались как «путь не разрешён» (замерено на
// прогоне 21.11.2026: кириллический файл в рабочем каталоге → 400).
// Существование самого файла проверяется отдельно, ниже.
const WORKSPACE_DIR = process.env.DD_WORKSPACE_DIR || path.join(os.tmpdir(), 'strudel-deepdive');
const ALLOWED_ROOTS = [
  path.resolve(WORKSPACE_DIR),
  path.resolve(projectRoot, 'public/demo'),
  path.resolve(projectRoot, 'tests/fixtures/audio'),
];

/**
 * Путь внутри разрешённого корня? Никаких «..» и никаких ссылок в обход:
 * путь разворачивается (resolve) и сравнивается с корнем по границе.
 */
function allowedPath(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const resolved = path.resolve(candidate);
  for (const root of ALLOWED_ROOTS) {
    if (resolved === root || resolved.startsWith(root + path.sep)) return resolved;
  }
  return null;
}

/** Демо-трек проекта: он короткий и предсказуемый — для показа и для теста. */
function demoTrack() {
  const demo = path.resolve(projectRoot, 'public/demo/preview.wav');
  return existsSync(demo) ? demo : null;
}

// Состояние сервиса: 200, если он отвечает; 503 — если нет. Ответ «сервис
// недоступен» — это тоже результат, просто неуспешный.
router.get('/api/moss/health', async (_req, res) => {
  try {
    const health = await guardedHealth();
    if (!health.ready) {
      res.status(503).json({
        available: false,
        reason: health.reason || 'Сервис MOSS недоступен',
        vram_alloc_mb: health.vram_alloc_mb ?? null,
        vram_limit_mb: health.vram_limit_mb ?? null,
        hint: 'Поднимите сервис: node scripts/moss-service.mjs start',
      });
      return;
    }
    res.json({
      available: true,
      ...health.health,
      vram_limit_mb: health.vram_limit_mb,
      // Очередь сервиса: видно, что запросы стоят в очереди и сколько
      // провалилось по таймауту ожидания (moss-queue-timeout).
      queue: health.queue ?? null,
    });
  } catch (err) {
    res.status(503).json({
      available: false,
      reason: err?.message || 'Сервис MOSS недоступен',
      hint: 'Поднимите сервис: node scripts/moss-service.mjs start',
    });
  }
});

/**
 * Оценка трека. Тело: {path?, demo?, prompt?, max_new_tokens?}.
 */
router.post('/api/moss/analyze', async (req, res) => {
  const requested = req.body?.path;
  const useDemo = req.body?.demo === true || req.body?.demo === '1';
  const maxNewTokens = Math.max(32, Math.min(1024, Number(req.body?.max_new_tokens) || 256));
  const prompt = typeof req.body?.prompt === 'string' && req.body.prompt.trim()
    ? req.body.prompt.trim()
    : MUSIC_ANALYSIS_PROMPT;

  let target = null;
  if (useDemo) {
    target = demoTrack();
    if (!target) {
      res.status(404).json({ error: 'Демо-трек не найден: public/demo/preview.wav' });
      return;
    }
  } else {
    target = allowedPath(requested);
    if (!target) {
      res.status(400).json({
        error: 'Путь не разрешён: оценять можно только файлы из рабочего каталога разбора, public/demo и tests/fixtures/audio.',
        allowedRoots: ALLOWED_ROOTS,
      });
      return;
    }
    if (!existsSync(target)) {
      res.status(404).json({ error: 'Файл не найден' });
      return;
    }
  }

  const assessment = await guardedAssess({ path: target }, {
    role: 'demo',
    prompt,
    maxNewTokens,
    format: 'json',
  });
  if (!assessment.available) {
    res.status(assessment.code === 'moss-audio-format-error' ? 400 : 503).json({
      error: assessment.reason || 'Сервис MOSS не ответил',
      code: assessment.code ?? null,
      available: false,
    });
    return;
  }
  res.json({
    available: true,
    file: path.basename(target),
    assessment,
    // Явная пометка: это текст модели, а не измерение.
    measured: false,
  });
});

export default router;
