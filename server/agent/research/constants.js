// Константы стиля: сжатие фактов ресёрча в строгий JSON (§2 системного промта).
//
// ЗАЧЕМ. Промт требовал «сжать в строгий JSON музыкальных констант» и «результат
// кэшируется в знания — повторный запрос стиля идёт из кэша». В коде не было
// ни схемы, ни проверки, ни кэша: страница целиком уходила в наблюдение, и
// модель могла придумать константы, поля и источники.
//
// ТРИ ЧАСТИ, И КАЖДАЯ ПРОВЕРЯЕМА.
// 1. СХЕМА. Константы имеют ровно те поля, что перечислены в политике
//    (quality-policy.yaml: research.json_constants_fields), а `confidence` — из
//    перечисления (research.confidence_values). Лишнее поле — ошибка
//    (strict), а не «потом разберёмся».
// 2. КЭШ. Стиль исследуется один раз: константы лежат в data/style-constants.json
//    и находятся через `library_search(kind:'knowledge')`.
// 3. ЧЕСТНОСТЬ. `sources` — только реально посещённые URL, `confidence: none`
//    означает «фактов нет», а не «факты выдуманы».

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { policyValue } from '../../prompts/policy.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../../..');
const CACHE_FILE = join(root, 'data/style-constants.json');

/**
 * Схема констант стиля.
 *
 * Поля ровно те, что перечислены в политике: `research.json_constants_fields`.
 * Соответствие проверяет тест (tests/unit/agent-research-constants.test.js) —
 * иначе схема и политика разъедутся, а заметят об этом пользователи.
 */
export const ResearchConstantsSchema = z.object({
  genre: z.string().min(1).max(120),
  bpm_range: z.tuple([
    z.number().int().min(30).max(300),
    z.number().int().min(30).max(300),
  ]),
  typical_key: z.string().min(1).max(120),
  drum_pattern: z.string().min(1).max(600),
  timbre_keywords: z.array(z.string().min(1).max(120)).min(1).max(24),
  mixing_rules: z.array(z.string().min(1).max(300)).min(1).max(24),
  strudel_hints: z.string().min(1).max(600),
  sources: z.array(z.string().url()).min(1).max(24),
  confidence: z.enum(['measured', 'partial', 'none']),
}).strict();

/** Ключ стиля в кэше: нормализованная строка. */
export function styleKey(style) {
  return String(style ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Разбирает и проверяет константы из ответа модели.
 *
 * Модель часто оборачивает JSON в markdown или добавляет текст вокруг —
 * поэтому JSON вырезается, а не парсится целиком.
 *
 * @param {unknown} payload объект или текст с JSON
 * @returns {{ok:boolean, constants:object|null, errors:string[]}}
 */
export function parseConstants(payload) {
  let value = payload;
  if (typeof payload === 'string') {
    const fenced = payload.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1].trim() : payload.trim();
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start === -1 || end <= start) {
      return { ok: false, constants: null, errors: ['константы не найдены: в тексте нет JSON-объекта'] };
    }
    try {
      value = JSON.parse(body.slice(start, end + 1));
    } catch (err) {
      return { ok: false, constants: null, errors: [`константы не разобрались как JSON: ${err.message}`] };
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, constants: null, errors: ['константы — не объект'] };
  }
  const parsed = ResearchConstantsSchema.safeParse(value);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'константы'}: ${issue.message}`);
    return { ok: false, constants: null, errors };
  }
  return { ok: true, constants: parsed.data, errors: [] };
}

/**
 * Кэш констант стилей. Файл в data/: переживает перезапуск, виден в репозитории
 * и не раздувает код.
 */
export function readConstantsCache() {
  try {
    if (!existsSync(CACHE_FILE)) return {};
    const parsed = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // Повреждённый кэш — не повод падать: факты просто придётся собрать заново.
    return {};
  }
}

/**
 * Константы стиля из кэша.
 * @param {string} style
 * @returns {object|null}
 */
export function cachedConstants(style) {
  const cache = readConstantsCache();
  const entry = cache[styleKey(style)];
  if (!entry || typeof entry !== 'object') return null;
  // Из кэша тоже проверяем: старый или подправленный файл не должен проходить
  // мимо схемы.
  const parsed = ResearchConstantsSchema.safeParse(entry.constants ?? entry);
  return parsed.success ? parsed.data : null;
}

/**
 * Кладёт константы в кэш.
 *
 * @param {string} style
 * @param {object} constants
 * @returns {{ok:boolean, reason?:string}}
 */
export function writeConstantsCache(style, constants) {
  const parsed = ResearchConstantsSchema.safeParse(constants);
  if (!parsed.success) return { ok: false, reason: 'константы не прошли схему — в кэш не пишем' };
  const cache = readConstantsCache();
  cache[styleKey(style)] = {
    style: String(style ?? '').trim(),
    constants: parsed.data,
    updatedAt: new Date().toISOString(),
  };
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    writeFileSync(CACHE_FILE, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `кэш не записан: ${err?.message || err}` };
  }
}

/**
 * Поля констант из политики — источник истины для проверки схемы.
 * @returns {string[]}
 */
export function policyFields() {
  return policyValue('research.json_constants_fields');
}

/**
 * Значения confidence из политики.
 * @returns {string[]}
 */
export function policyConfidenceValues() {
  return policyValue('research.confidence_values');
}
