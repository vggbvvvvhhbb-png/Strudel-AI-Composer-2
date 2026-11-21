// Оценка звука моделью MOSS-Audio: промпт, кодирование и нормализация.
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Клиент (client.js) говорит с сервисом и знает
// про HTTP. Здесь — про смысл: какой вопрос задать модели, что считать
// ответом и как этот ответ должен выглядеть в проекте.
//
// ПРАВИЛО ЧЕСТНОСТИ. Ответ MOSS — это ОЦЕНКА МОДЕЛИ, а не измерение.
// Поэтому он помечен `source: 'moss-audio-4b-instruct'` и `measured: false`.
// Проверка операций по-прежнему идёт по измерениям DSP (см.
// server/deepdive/refine/ops.js). Если MOSS молчит — это «нет данных»,
// а не «всё хорошо».
//
// ЗАПРЕТ НА ЧИСЛА (D-176). Модель больше НЕ оценивает темп и тональность.
// Замер E-056 показал: средняя ошибка темпа 22 BPM (4-бит) и 24.25 BPM
// (8-бит) при согласии повторов 1.0 — то есть модель не измеряет темп, а
// угадывает его и угадывает уверенно. Такие числа в проекте опасны тем,
// что выглядят как измерение. Поэтому:
//   • промпт запрещает называть BPM и тональность;
//   • Node-слой ВЫРЕЗАЕТ tempo_bpm и key из ответа, даже если модель их
//     назвала вопреки запрету;
//   • в цикл рефайна уходит только семантика (проблемы микса, тембр,
//     настроение) с пометкой measured: false.

import { encodeWav } from '../../../src/core/wav.js';
import { mossAnalyzeBytes, mossAnalyzeFile } from './client.js';
import { MOSS_INVALID_JSON, tryParseJson } from './json.js';

/**
 * Промпт разбора. На английском: карточка модели и инструкции MOSS-Audio
 * английские, и модель на них обучена.
 *
 * ЗАЧЕМ JSON. Ответ приходит текстом, но циклу рефайна нужен список
 * проблем, а не проза: по прозе пришлось бы искать слова регулярками.
 * JSON даёт структуру, а строгий разбор (json.js) — гарантию, что
 * структура есть. Если модели не удалось ответить JSON — это честная
 * ошибка moss-invalid-json, а не молчаливая пустая оценка.
 */
export const MUSIC_ANALYSIS_PROMPT = [
  'You are a sound engineer listening to a music mix.',
  'Judge ONLY the quality of the mix and the genre characteristics.',
  'You are FORBIDDEN to state the tempo in BPM and the key or tonality.',
  'If you are unsure about something, write "unknown".',
  'Focus on mix problems: "muddy low-mid", "boomy bass", "harsh highs",',
  '"lack of stereo width", "thin low end", "clipping", "narrow dynamics".',
  'Answer with ONLY a JSON object and nothing else:',
  '{"mix_issues": ["..."], "instruments": ["..."], "mood": "...", "strengths": ["..."]}.',
].join(' ');

/** Промпт покороче — когда нужно понять, что именно сломалось в миксе. */
export const MIX_PROBLEM_PROMPT = [
  'Listen to this music mix and describe only what is wrong with it:',
  'balance between drums, bass and melody, muddiness, harshness,',
  'clipping, missing low end, and overall clarity.',
  'You are FORBIDDEN to state the tempo in BPM and the key or tonality;',
  'write "unknown" if you are unsure.',
  'Be specific and short.',
].join(' ');

/** Поля, которые ждём от JSON-ответа модели. */
export const SEMANTIC_FIELDS = ['mix_issues', 'instruments', 'mood', 'strengths'];

/**
 * Числа, которые MOSS назвала в тексте.
 *
 * ЗАЧЕМ ВООБЩЕ РЕГУЛЯРКИ, ЕСЛИ ТЕМП ЗАПРЕЩЁН. Регулярки остались для
 * ИСТОРИЧЕСКОГО ЗАМЕРА (E-056, scripts/probe-moss.mjs): там они считали
 * ошибку угадывания. В проекте эти числа не используются: см. D-176 и
 * `stripForbiddenEstimates` ниже — из нормализованной оценки tempo_bpm и
 * key вырезаются всегда.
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
 * Вырезание запрещённых чисел из оценки (D-176).
 *
 * ЗАЧЕМ ЭТО В NODE-СЛОЕ, А НЕ ТОЛЬКО В ПРОМПТЕ. Промпт — это просьба.
 * Модель может её нарушить (и нарушает: см. E-056). Поэтому запрет
 * продублирован в коде: tempo_bpm и key не выходят из оценки ни при
 * каких условиях.
 *
 * @param {object} estimates оценки из текста
 * @returns {object} копия без tempo_bpm и key
 */
export function stripForbiddenEstimates(estimates) {
  const out = { ...(estimates ?? {}) };
  delete out.tempo_bpm;
  delete out.key;
  return out;
}

/**
 * Маскирование запрещённых чисел В ТЕКСТЕ.
 *
 * ЗАЧЕМ, ЕСЛИ ЧИСЛА И ТАК ВЫРЕЗАНЫ ИЗ estimates. Оценка попадает в цикл
 * рефайна текстом. Если в тексте остаётся «128 BPM», модель цикла может
 * зацепиться за это число — и это ровно тот путь, ради которого запрет и
 * вводился. Поэтому числа маскируются и в тексте: остаются слова о
 * качестве звука, исчезают числа о темпе и тональности.
 *
 * Ключ маскируется только с заглавной буквы: «C minor» — это тональность,
 * а «a minor chord» — это аккорд, и маскировать его нельзя.
 *
 * @param {string} text ответ модели
 */
export function redactForbiddenNumbers(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/\b\d{2,3}\s*(?:bpm|BPM)\b/g, '[темп скрыт: оценка его не измеряет]')
    .replace(/\b[A-G](?:#|b)?\s+(major|minor|maj|min)\b/g, '[тональность скрыта: оценка её не измеряет]');
}

/**
 * Семантическая часть разбора: список проблем, инструменты, настроение.
 * Всё это — слова, а не числа: слова можно сравнивать с тем, что
 * измерено, числа — нельзя.
 */
function semanticFrom(parsed) {
  const list = (value) => (Array.isArray(value)
    ? value
      .filter((item) => typeof item === 'string' && item.trim())
      // Числа маскируются и здесь: оценка не должна нести числа темпа или
      // тональности ни в каком виде (D-176).
      .map((item) => redactForbiddenNumbers(item))
    : []);
  return {
    mix_issues: list(parsed?.mix_issues),
    instruments: list(parsed?.instruments),
    mood: typeof parsed?.mood === 'string' ? redactForbiddenNumbers(parsed.mood) : '',
    strengths: list(parsed?.strengths),
  };
}

/**
 * Нормализация ответа сервиса в вид, который видит цикл и маршрут.
 *
 * @param {object} result ответ mossAnalyze*
 * @param {object} [options] {role, format: 'json'|'text'}
 */
export function normalizeAssessment(result, { role = 'unknown', format = 'json' } = {}) {
  const rawText = typeof result?.text === 'string' ? result.text.trim() : '';
  // Числа темпа и тона маскируются в тексте (D-176): оценка — про звук,
  // а не про числа, которые модель не измеряет.
  const text = redactForbiddenNumbers(rawText);
  const base = {
    available: Boolean(text),
    role,
    source: 'moss-audio-4b-instruct',
    measured: false,
    text,
    // Числа темпа и тона вырезаны всегда (D-176).
    estimates: stripForbiddenEstimates(extractEstimates(rawText)),
    metrics: {
      audio_seconds: result?.audio_seconds ?? null,
      new_tokens: result?.new_tokens ?? null,
      elapsed_s: result?.elapsed_s ?? null,
      tokens_per_s: result?.tokens_per_s ?? null,
      vram_peak_mb: result?.vram_peak_mb ?? null,
    },
    // Почему это не измерение — одной строкой, чтобы это текст не потерялся
    // при копировании отчёта.
    note: 'оценка аудио-модели, а не измерение: значения не подтверждают операции',
  };

  if (!text) {
    return { ...base, available: false, semantic: null, reason: 'сервис MOSS не ответил текстом' };
  }

  if (format !== 'json') {
    return { ...base, semantic: null };
  }

  const parsed = tryParseJson(rawText);
  if (!parsed.ok) {
    // Строгая ошибка вместо «пустой, но успешной» оценки: лучше явный
    // отказ, чем тишина, которую примут за «всё хорошо».
    return {
      ...base,
      available: false,
      code: MOSS_INVALID_JSON,
      semantic: null,
      reason: parsed.error,
    };
  }
  return { ...base, semantic: semanticFrom(parsed.value) };
}

/** Оценка, которой нет. */
export function unavailableAssessment(reason, { role = 'unknown', code = null } = {}) {
  return {
    available: false,
    role,
    source: 'moss-audio-4b-instruct',
    measured: false,
    text: '',
    estimates: {},
    semantic: null,
    metrics: {},
    note: 'нет данных',
    reason: String(reason || 'сервис MOSS не ответил'),
    ...(code ? { code } : {}),
  };
}

/**
 * Оценка звука: файл на диске или каналы в памяти.
 *
 * @param {object} input {path} либо {channels, sampleRate}
 * @param {object} options {role, prompt, maxNewTokens, baseUrl, timeoutMs, format}
 * @returns {Promise<object>} оценка; при недоступности — {available:false, reason}
 */
export async function assessAudio(input, options = {}) {
  const role = options.role || 'unknown';
  const format = options.format || 'json';
  try {
    if (input?.path) {
      const result = await mossAnalyzeFile(input.path, options);
      return normalizeAssessment(result, { role, format });
    }
    if (Array.isArray(input?.channels) && input.channels.length) {
      const wav = encodeWav(input.channels, Number(input.sampleRate) || 48000);
      const result = await mossAnalyzeBytes(wav, {
        ...options,
        filename: options.filename || `${role}.wav`,
      });
      return normalizeAssessment(result, { role, format });
    }
    return unavailableAssessment('нечего оценивать: нет ни файла, ни каналов', { role });
  } catch (err) {
    return unavailableAssessment(err?.message || String(err), {
      role,
      code: err?.code ?? null,
    });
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
  // Семантика: какие проблемы ушли, какие появились. Это и есть то, ради
  // чего оценка нужна циклу (D-176).
  const beforeIssues = new Set(reference?.semantic?.mix_issues ?? []);
  const afterIssues = new Set(candidate?.semantic?.mix_issues ?? []);
  const issues = {
    fixed: [...beforeIssues].filter((item) => !afterIssues.has(item)),
    introduced: [...afterIssues].filter((item) => !beforeIssues.has(item)),
    remaining: [...afterIssues].filter((item) => beforeIssues.has(item)),
  };
  return {
    available: Boolean(reference?.available || candidate?.available),
    fields,
    issues,
    reference_text: reference?.text ?? '',
    candidate_text: candidate?.text ?? '',
    note: 'сравнение оценок модели, а не измерений',
  };
}
