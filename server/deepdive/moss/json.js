// Строгий разбор JSON: из ответа модели берётся ТОЛЬКО валидный JSON.
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ СЛОЙ. МOSS-Audio — аудио-языковая модель: она отвечает
// свободным текстом, и в этом тексте JSON может быть окружён рассуждением
// («The mix sounds muddy. Here is my analysis: {…}») или обёрнут в
// markdown-обёртку (```json … ```). Раньше такой ответ либо падал, либо
// молча превращался в `undefined` — а «нет данных» и «молчаливый провал»
// разные вещи: первое честно, второе прячет дефект.
//
// ПРАВИЛО МОДУЛЯ. Либо валидный JSON — либо строгая ошибка с кодом
// `moss-invalid-json`. Никаких «примерно», «наверное» и частичных разборов:
// частичный разбор опаснее отсутствия данных, потому что выглядит как данные.

/** Код ошибки, который видно и в HTTP-ответе, и в отчёте цикла. */
export const MOSS_INVALID_JSON = 'moss-invalid-json';

/** Ошибка строгого разбора JSON. Ничего не «додумывает» — только факт. */
export class MossJsonError extends Error {
  constructor(message, { detail = null } = {}) {
    super(message);
    this.name = 'MossJsonError';
    this.code = MOSS_INVALID_JSON;
    this.stage = 'json';
    this.detail = detail;
  }
}

/**
 * Кандидаты на JSON внутри текста: сначала markdown-обёртка, потом — все
 * места, где начинается объект или массив.
 *
 * @param {string} text исходный текст ответа
 * @returns {string[]} кандидаты в порядке убывания приоритета
 */
function jsonCandidates(text) {
  const source = String(text ?? '');
  const candidates = [];

  // 1. Markdown-обёртка: ```json … ``` или просто ``` … ```
  const fenced = source.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fenced && fenced[1].trim()) candidates.push(fenced[1].trim());

  // 2. Сам текст целиком — если это ровно JSON.
  const trimmed = source.trim();
  if (trimmed) candidates.push(trimmed);

  // 3. Первый '{' и первый '[' — с балансировкой скобок, чтобы не разрезать
  //    JSON по строке внутри объекта.
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const slice = balancedSlice(source, open, close);
    if (slice) candidates.push(slice);
  }

  return [...new Set(candidates)];
}

/**
 * Срез от первой открывающей скобки до её пары, с учётом строк и
 * экранирования. null — если пара не закрылась.
 */
function balancedSlice(text, open, close) {
  const start = text.indexOf(open);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Разбор JSON из текста. Бросает MossJsonError, если валидного JSON нет.
 * @param {string} text
 * @returns {any} разобранное значение
 */
export function parseJsonStrict(text, { label = 'ответ модели' } = {}) {
  const result = tryParseJson(text);
  if (result.ok) return result.value;
  throw new MossJsonError(`${label}: валидный JSON не найден`, {
    detail: String(text ?? '').slice(0, 400),
  });
}

/**
 * Мягкий вариант: не бросает, а отдаёт {ok, value|error}.
 * @param {string} text
 * @returns {{ok:boolean, value?:any, error?:string}}
 */
export function tryParseJson(text) {
  const candidates = jsonCandidates(text);
  if (!candidates.length) {
    return { ok: false, error: `${MOSS_INVALID_JSON}: в ответе нет JSON` };
  }
  let lastError = 'неизвестная ошибка разбора';
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      // Ответ должен быть объектом или массивом: одиночное число или
      // строка — это не «разбор JSON от модели», это мусор.
      if (value === null || typeof value !== 'object') {
        lastError = `${MOSS_INVALID_JSON}: JSON не объект и не массив`;
        continue;
      }
      return { ok: true, value };
    } catch (err) {
      lastError = `${MOSS_INVALID_JSON}: ${err?.message ?? err}`;
    }
  }
  return { ok: false, error: lastError };
}

/**
 * Проверка, что в разобранном объекте есть ожидаемые поля.
 * Нужно, чтобы «JSON валиден» не значило «JSON полезен»: пустой объект
 * от модели — это «нет данных», а не успех.
 *
 * @param {any} value разобранный JSON
 * @param {string[]} required обязательные поля (на верхнем уровне)
 */
export function requireFields(value, required) {
  if (!value || typeof value !== 'object') {
    throw new MossJsonError('ответ модели: JSON не объект');
  }
  const missing = required.filter((field) => !(field in value));
  if (missing.length) {
    throw new MossJsonError(`ответ модели: нет обязательных полей (${missing.join(', ')})`);
  }
  return value;
}
