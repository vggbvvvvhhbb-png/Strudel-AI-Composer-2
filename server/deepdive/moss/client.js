// Node-клиент к локальному сервису MOSS-Audio-4B-Instruct.
//
// ЗАЧЕМ. MOSS-Audio — аудиоязыковая модель: она СЛЫШИТ трек и отвечает
// текстом (тембр, структура, настроение, инструменты). В проекте до этого
// момента звук измерялся только DSP-числами: температура не выводится из
// громкости, а «настроение трека» не имеет измерителя вообще. MOSS даёт
// качественную оценку — она нужна модели в цикле самоулучшения, чтобы
// понимать, ЧТО не так со звуком, а не только «на сколько сбит темп».
//
// ГРАНИЦА ОТВЕТСТВЕННОСТИ. MOSS — не измеритель. Её ответ — текст, и он
// попадает в проект как ОЦЕНКА, а не как измерение: никакое значение из
// её текста не подставляется в метрики и не используется как подтверждение
// операции. Проверка операций по-прежнему идёт по измерениям DSP (см.
// server/deepdive/refine/ops.js). Если MOSS молчит — это «нет данных»,
// а не «всё хорошо».
//
// СЕРВИС ЖИВЁТ НА МАШИНЕ ВЛАДЕЛЬЦА (D-097). Адрес приходит из окружения:
// MOSS_URL (по умолчанию http://127.0.0.1:8011). Сервис слушает только
// 127.0.0.1 и не имеет авторизации — это осознанно: он доступен только
// с localhost, и доступ к нему извне закрыт границей машины.
//
// ПОЧЕМУ НЕ fetch. Глобальный fetch — это undici с собственными таймаутами
// (headersTimeout 300 с). Разбор здесь короче, но правило остаётся тем же:
// единственный таймаут — тот, что задаём мы (node:http своих дефолтов не
// имеет). См. тот же довод в server/deepdive/analysis/client.js.

import http from 'node:http';
import https from 'node:https';

const DEFAULT_BASE_URL = process.env.MOSS_URL || 'http://127.0.0.1:8011';
// Генерация 300 токенов по 30-секундному треку на RTX 2060 SUPER (4-бит)
// идёт около 40–60 с. Запас — на медленную машину и на длинный трек.
const DEFAULT_TIMEOUT_MS = Number(process.env.MOSS_TIMEOUT_MS || 180000);

/** Ошибка сервиса MOSS: понятный текст + стадия, на которой он упал. */
export class MossError extends Error {
  constructor(message, { stage = 'moss', detail = null, status = null } = {}) {
    super(message);
    this.name = 'MossError';
    this.stage = stage;
    this.detail = detail;
    this.status = status;
  }
}

function mossUrl(pathname, baseUrl = DEFAULT_BASE_URL) {
  return `${baseUrl.replace(/\/+$/, '')}${pathname}`;
}

/**
 * HTTP-запрос без `headersTimeout` (см. шапку модуля).
 * @returns {Promise<{ok:boolean,status:number,text:string}>}
 */
function httpRequest(url, { method = 'GET', headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    let timer = null;
    let timedOut = false;

    const req = transport.request(target, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (timer) clearTimeout(timer);
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
    });

    req.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (timedOut) err.timedOut = true;
      reject(err);
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        req.destroy(new Error(`превышен таймаут ${timeoutMs} мс`));
      }, timeoutMs);
    }

    req.end(body);
  });
}

/**
 * Запрос к сервису MOSS с разбором JSON-ответа.
 * @param {string} pathname путь на сервисе
 * @param {object|null} body тело запроса (null — GET)
 */
async function request(pathname, body, { timeoutMs = DEFAULT_TIMEOUT_MS, stage = 'moss', baseUrl, headers, raw } = {}) {
  let response;
  try {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    response = await httpRequest(mossUrl(pathname, baseUrl), {
      method: payload === undefined ? 'GET' : 'POST',
      headers: payload === undefined
        ? headers
        : {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(payload),
            ...(headers || {}),
          },
      body: payload ?? raw,
      timeoutMs,
    });
  } catch (err) {
    if (err?.timedOut) {
      throw new MossError(`Сервис MOSS не ответил за ${Math.round(timeoutMs / 1000)} с`, { stage });
    }
    throw new MossError(`Сервис MOSS недоступен: ${err?.message || err}`, { stage });
  }

  let payload = null;
  try {
    payload = response.text ? JSON.parse(response.text) : null;
  } catch {
    throw new MossError('Сервис MOSS вернул не-JSON', { stage, detail: response.text.slice(0, 400), status: response.status });
  }
  if (!response.ok) {
    throw new MossError(payload?.error || `Сервис MOSS ответил ${response.status}`, {
      stage,
      detail: payload?.last_error ?? null,
      status: response.status,
    });
  }
  return payload;
}

/**
 * Состояние сервиса: готов ли, какая модель, сколько видеопамяти.
 * Бросает MossError, если сервис не отвечает — вызывающий сам решает,
 * что это значит (для маршрута это 503, для цикла — «нет данных»).
 */
export async function mossHealth({ baseUrl = DEFAULT_BASE_URL, timeoutMs = 10000 } = {}) {
  const payload = await request('/health', undefined, { timeoutMs, stage: 'health', baseUrl });
  return {
    url: baseUrl,
    status: payload?.status ?? 'unknown',
    model: payload?.model ?? null,
    device: payload?.device ?? null,
    vram_alloc_mb: payload?.vram_alloc_mb ?? null,
    vram_free_mb: payload?.vram_free_mb ?? null,
    vram_total_mb: payload?.vram_total_mb ?? null,
    model_load_s: payload?.model_load_s ?? null,
    uptime_s: payload?.uptime_s ?? null,
    requests: payload?.requests ?? null,
    errors: payload?.errors ?? null,
    last_error: payload?.last_error ?? null,
  };
}

/**
 * Разбор файла на диске машины, где живёт сервис.
 * @param {string} path путь к WAV (сервис и проект — одна машина)
 */
export async function mossAnalyzeFile(path, options = {}) {
  const payload = await request('/analyze', {
    audio_path: path,
    prompt: options.prompt || 'Describe this audio.',
    max_new_tokens: Number(options.maxNewTokens ?? 256),
    do_sample: Boolean(options.doSample),
    temperature: Number(options.temperature ?? 1.0),
    top_p: Number(options.topP ?? 1.0),
    top_k: Number(options.topK ?? 50),
  }, {
    ...options,
    stage: options.stage || 'analyze',
  });
  return normalizeResult(payload);
}

/**
 * Разбор аудио из памяти: байты уходят сырым телом с audio/wav.
 * Так работает рефайн-цикл — рендер кандидата не пишется на диск, а
 * кодировать его в WAV можно на лету.
 * @param {Buffer} buffer содержимое WAV
 */
export async function mossAnalyzeBytes(buffer, options = {}) {
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const filename = options.filename || 'candidate.wav';
  const payload = await request('/analyze', undefined, {
    ...options,
    stage: options.stage || 'analyze',
    headers: {
      'Content-Type': 'audio/wav',
      'Content-Length': String(body.length),
      'X-Filename': filename,
      'X-Prompt': options.prompt || 'Describe this audio.',
      'X-Max-New-Tokens': String(Number(options.maxNewTokens ?? 256)),
    },
    raw: body,
  });
  return normalizeResult(payload);
}

/** Единый вид ответа: текст + числа замера модели. */
function normalizeResult(payload) {
  return {
    text: typeof payload?.text === 'string' ? payload.text : '',
    audio_seconds: payload?.audio_seconds ?? null,
    new_tokens: payload?.new_tokens ?? null,
    elapsed_s: payload?.elapsed_s ?? null,
    tokens_per_s: payload?.tokens_per_s ?? null,
    vram_peak_mb: payload?.vram_peak_mb ?? null,
  };
}

export const MOSS_DEFAULT_BASE_URL = DEFAULT_BASE_URL;
export const MOSS_DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
