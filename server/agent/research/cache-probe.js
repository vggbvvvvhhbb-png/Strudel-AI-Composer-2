// Зонд кэша стиля: «этот стиль уже исследован?» — до того, как модель начнёт
// искать.
//
// ЗАЧЕМ. §2 системного промта обещает: «результат кэшируется в знания —
// повторный запрос стиля идёт из кэша». Пока это обещание держало только
// память модели: она должна была сама вспомнить, что инструмент
// `style_constants` стоит вызвать, иначе уходила в `web_search` и платила за
// тот же стиль второй раз. Зонд делает сверку детерминированной: цикл сам
// смотрит в кэш и, если стиль уже есть, отдаёт константы модели в готовом
// виде — с источниками и с честной пометкой уверенности.
//
// ЧЕСТНОСТЬ. Совпадение стиля и запроса — эвристика, а не доказанный факт:
// поэтому в блок попадают ТОЛЬКО те константы, что лежат в кэше, с их
// `confidence` и источниками. Ничего не домысливается. Если стиль не найден —
// возвращается `null`, и агент исследует его как обычно.

import {
  ResearchConstantsSchema,
  readConstantsCache,
  cacheFilePath,
} from './constants.js';

/**
 * Нормализация текста: нижний регистр, буквы/цифры отделены пробелами.
 * «Phonk-Drift, 2019» → «phonk drift 2019».
 * @param {unknown} value
 * @returns {string}
 */
function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Слова ключа стиля.
 * @param {string} key
 * @returns {string[]}
 */
function styleWords(key) {
  return normalizeText(key).split(' ').filter((word) => word.length > 1);
}

/**
 * Есть ли слово в тексте как отдельное слово.
 *
 * Текст обрамляется пробелами: иначе последнее слово запроса («…в стиле
 * phonk drift») никогда не находилось — после него нет пробела.
 *
 * @param {string} normalized нормализованный текст
 * @param {string} word
 * @returns {boolean}
 */
function hasWord(normalized, word) {
  return ` ${normalized} `.includes(` ${word} `);
}

/**
 * Упоминается ли слово как стиль: рядом «стиль/жанр/style/genre».
 *
 * Однословные названия (pop, rock) иначе срабатывали бы на любом запросе со
 * словом «pop» — и в кэш-блок попадал бы чужой стиль.
 *
 * @param {string} normalized нормализованный текст запроса
 * @param {string} word
 * @returns {boolean}
 */
function hasStyleContext(normalized, word) {
  const cue = '(стил|жанр|genre|style|направлени|минус|в стиле)';
  const before = new RegExp(`${cue}[^.!?]{0,40}\\b${word}\\b`);
  const after = new RegExp(`\\b${word}\\b[^.!?]{0,24}(стил|жанр|genre|style)`);
  return before.test(normalized) || after.test(normalized);
}

/**
 * Ищет в кэше стиль, упомянутый в запросе.
 *
 * Правило: все слова ключа есть в запросе. Для однословного ключа нужно ещё
 * и слово «стиль» рядом. Из нескольких совпадений побеждает самое
 * специфичное (больше слов) — «phonk drift» важнее «drift».
 *
 * @param {string} prompt запрос пользователя
 * @param {{cache?:object, path?:string}} [options]
 * @returns {{style:string, key:string, constants:object, updatedAt:string|null}|null}
 */
export function matchCachedStyle(prompt, options = {}) {
  const cache = options.cache ?? readConstantsCache(options.path ?? cacheFilePath());
  const normalized = normalizeText(prompt);
  if (!normalized) return null;

  let best = null;
  for (const [key, entry] of Object.entries(cache)) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry.constants ?? null;
    if (!raw || typeof raw !== 'object') continue;
    const parsed = ResearchConstantsSchema.safeParse(raw);
    if (!parsed.success) continue;

    const words = styleWords(key);
    if (!words.length) continue;
    const allPresent = words.every((word) => hasWord(normalized, word));
    if (!allPresent) continue;
    if (words.length === 1 && !hasStyleContext(normalized, words[0])) continue;

    if (!best || words.length > best.score) {
      best = {
        style: entry.style ?? key,
        key,
        constants: parsed.data,
        updatedAt: entry.updatedAt ?? null,
        score: words.length,
      };
    }
  }
  return best;
}

/**
 * Блок для модели: константы из кэша, готовые к использованию.
 *
 * Модель получает ровно то, что лежит в кэше: никаких добавленных полей и
 * никаких «улучшенных» значений.
 *
 * @param {{style:string, constants:object, updatedAt?:string|null}} entry
 * @returns {string}
 */
export function cachedStyleBlock(entry) {
  const c = entry?.constants;
  if (!c || typeof c !== 'object') return '';
  const bpm = Array.isArray(c.bpm_range) ? `${c.bpm_range[0]}–${c.bpm_range[1]}` : '—';
  return [
    'КЭШ СТИЛЯ — этот стиль уже исследован. НЕ исследуй его заново и НЕ вызывай',
    'web_search по нему: бери эти константы как факты (confidence — честная оценка).',
    `стиль: ${entry.style}`,
    `жанр: ${c.genre}`,
    `BPM: ${bpm}`,
    `типичный ключ: ${c.typical_key}`,
    `паттерн ударных: ${c.drum_pattern}`,
    `тембры: ${c.timbre_keywords.join(', ')}`,
    `правила сведения: ${c.mixing_rules.join('; ')}`,
    `подсказки Strudel: ${c.strudel_hints}`,
    `уверенность: ${c.confidence}`,
    `источники: ${(c.sources ?? []).join(', ')}`,
  ].join('\n');
}

/**
 * Короткая строка для панели: что взятo из кэша.
 * @param {{style:string, constants:object}} entry
 * @returns {string}
 */
export function cachedStyleSummary(entry) {
  const c = entry?.constants;
  if (!c) return '';
  const bpm = Array.isArray(c.bpm_range) ? `${c.bpm_range[0]}–${c.bpm_range[1]}` : '—';
  return `стиль «${entry.style}» уже исследован: ${c.genre}, BPM ${bpm}, ключ ${c.typical_key} `
    + `(уверенность: ${c.confidence}, источников: ${(c.sources ?? []).length})`;
}
