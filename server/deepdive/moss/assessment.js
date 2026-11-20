// Оценка звука моделью MOSS-Audio: промпт, кодирование и нормализация.
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Клиент (client.js) говорит с сервисом и знает
// про HTTP. Здесь — про смысл: какой вопрос задать модели, что считать
// ответом и как этот ответ должен выглядеть в проекте.
//
// ПРАВИЛО ЧЕСТНОСТИ. Ответ MOSS — это ОЦЕНКА МОДЕЛИ, а не измерение.
// Поэтому он помечен `source: 'moss-audio-4b-instruct'` и `measured: false`,
// а числа, вытащенные регулярками из её текста, живут в отдельном поле
// `estimates` с тем же признаком. В метрики они не попадают и операции
// не подтверждают: проверка операций идёт по DSP-измерениям.
//
// «НЕТ ДАННЫХ» ≠ 0. Если сервис не ответил, оценка возвращается как
// {available: false, reason: '…'} — вызывающий сам решает, что с этим
// делать (цикл рефайна зафиксирует это в честности итерации, маршрут
// отдаст 503).

import { encodeWav } from '../../../src/core/wav.js';
import { mossAnalyzeBytes, mossAnalyzeFile } from './client.js';

/**
 * Промпт разбора. На английском: карточка модели и инструкции MOSS-Audio
 * английские, и модель на них обучена.
 *
 * Вопросов много намеренно: у модели есть ограничение по длине ответа
 * (max_new_tokens), и один широкий вопрос даёт более полный ответ, чем
 * пять узких по отдельности.
 */
export const MUSIC_ANALYSIS_PROMPT = [
  'Describe this music track for a sound engineer.',
  'Answer in this order: tempo in BPM, key and mode, time signature,',
  'main instruments and their timbre, track structure and sections,',
  'overall mood and energy, and any production problems you hear',
  '(muddy low end, harsh highs, clipping, weak low end, unbalanced mix).',
].join(' ');

/** Промпт покороче — когда нужно понять, что именно сломалось в миксе. */
export const MIX_PROBLEM_PROMPT = [
  'Listen to this music mix and describe only what is wrong with it:',
  'balance between drums, bass and melody, muddiness, harshness,',
  'clipping, missing low end, and overall clarity.',
  'Be specific and short.',
].join(' ');

/**
 * Числа, которые MOSS назвала в тексте.
 *
 * ЗАЧЕМ РЕГУЛЯРКИ. Модель отвечает текстом, а циклу самоулучшения нужно
 * сравнить «оригинал» и «кандидата». Если разница только в тексте, сравнивать
 * их придётся глазами. Регулярки дают ЧИСЛО, но это число — оценка
 * модели, а не замер: помечаем его честно и не даём ему подтверждать
 * операции (см. server/deepdive/refine/ops.js).
 *
 * @param {string} text ответ модели
 */
export function extractEstimates(text) {
  const source = typeof text === 'string' ? text : '';
  const estimates = {};

  const bpm = source.match(/(\d{2,3})\s*(?:bpm|BPM)/);
  if (bpm) estimates.tempo_bpm = Number(bpm[1]);

  const key = source.match(/\b([A-Ga-g])(?:#|b)?\s*(major|minor|maj|min)\b/i);
  if (key) estimates.key = `${key[1].toUpperCase()}${key[2].toLowerCase()}`;

  const meter = source.match(/(\d{1,2}\s*\/\s*\d{1,2})\s*(?:time signature| meter)?/);
  if (meter && meter[1].includes('/')) estimates.meter = meter[1].replace(/\s+/g, '');

  return estimates;
}

/**
 * Нормализация ответа сервиса в вид, который видит цикл и маршрут.
 * @param {object} result ответ mossAnalyze*
 */
export function normalizeAssessment(result, { role = 'unknown' } = {}) {
  const text = typeof result?.text === 'string' ? result.text.trim() : '';
  return {
    available: Boolean(text),
    role,
    source: 'moss-audio-4b-instruct',
    measured: false,
    text,
    estimates: extractEstimates(text),
    metrics: {
      audio_seconds: result?.audio_seconds ?? null,
      new_tokens: result?.new_tokens ?? null,
      elapsed_s: result?.elapsed_s ?? null,
      tokens_per_s: result?.tokens_per_s ?? null,
    },
    // Почему это не измерение — одной строкой, чтобы это текст не потерялся
    // при копировании отчёта.
    note: 'оценка аудио-модели, а не измерение: значения не подтверждают операции',
  };
}

/** Оценка, которой нет. */
export function unavailableAssessment(reason, { role = 'unknown' } = {}) {
  return {
    available: false,
    role,
    source: 'moss-audio-4b-instruct',
    measured: false,
    text: '',
    estimates: {},
    metrics: {},
    note: 'нет данных',
    reason: String(reason || 'сервис MOSS не ответил'),
  };
}

/**
 * Оценка аудио: файл на диске или каналы в памяти.
 *
 * @param {object} input {path} либо {channels, sampleRate}
 * @param {object} options {role, prompt, maxNewTokens, baseUrl, timeoutMs}
 * @returns {Promise<object>} оценка; при недоступности — {available:false, reason}
 */
export async function assessAudio(input, options = {}) {
  const role = options.role || 'unknown';
  try {
    if (input?.path) {
      const result = await mossAnalyzeFile(input.path, options);
      return normalizeAssessment(result, { role });
    }
    if (Array.isArray(input?.channels) && input.channels.length) {
      const wav = encodeWav(input.channels, Number(input.sampleRate) || 48000);
      const result = await mossAnalyzeBytes(wav, {
        ...options,
        filename: options.filename || `${role}.wav`,
      });
      return normalizeAssessment(result, { role });
    }
    return unavailableAssessment('нечего оценивать: нет ни файла, ни каналов', { role });
  } catch (err) {
    return unavailableAssessment(err?.message || String(err), { role });
  }
}

/**
 * Короткое сравнение двух оценок: что изменилось в словах модели.
 * Для цикла это подсказка («тембр стал глуше»), а не измерение.
 *
 * @param {object} reference оценка оригинала
 * @param {object} candidate оценка кандидата
 */
export function diffAssessments(reference, candidate) {
  const fields = {};
  for (const key of ['tempo_bpm', 'key', 'meter']) {
    const before = reference?.estimates?.[key] ?? null;
    const after = candidate?.estimates?.[key] ?? null;
    if (before === null && after === null) continue;
    fields[key] = { reference: before, candidate: after, changed: before !== after };
  }
  return {
    available: Boolean(reference?.available || candidate?.available),
    fields,
    reference_text: reference?.text ?? '',
    candidate_text: candidate?.text ?? '',
    note: 'сравнение оценок модели, а не измерений',
  };
}
