// Политика качества: чтение `quality-policy.yaml` и подстановка в промт.
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ ФАЙЛ. В промте агента (`server/prompts/system-monumental.md`)
// нет «магических чисел»: коридоры приёмки, состав каталога и белый список
// сэмплов живут в `quality-policy.yaml`, а промт ссылается на них ключами
// вида `{{audio_acceptance.target_lufs}}`. Владелец меняет число в одном месте —
// и промт, и проверка, и приёмщик читают одно и то же.
//
// ПАРСЕР. Намеренно маленький: подмножество YAML — вложенные карты (отступ 2
// пробела), скаляры, списки в одну строку `[a, b]`, списки блоком `- item`,
// `null`/`true`/`false`, комментарии. Якоря, многострочные строки, вложенные
// списки и сложные ключи НЕ поддержаны: парсер падает с понятной ошибкой, а
// не молча разбирает файл неправильно. Зависимость `yaml` в проекте нет —
// и не нужна: файл пишет владелец, а не машина.
//
// FAIL-CLOSED. Неизвестный ключ в промте — исключение при загрузке, а не
// «пустая строка в промте». Молчаливая подстановка нуля научила бы модель
// работать с неверным числом.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
/** Путь к политике: корень репозитория. */
export const POLICY_PATH = join(here, '..', '..', 'quality-policy.yaml');

/**
 * Убирает комментарий из строки. Знак `#` считается комментарием только
 * если он стоит в начале строки или после пробела и не внутри кавычек.
 * @param {string} line
 * @returns {string}
 */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Скаляр или список в одну строку.
 * @param {string} raw
 * @returns {unknown}
 */
function parseScalar(raw) {
  const text = raw.trim();
  if (text === '' || text === 'null' || text === '~') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((item) => parseScalar(item));
  }
  if ((text.startsWith('"') && text.endsWith('"') && text.length > 1)
    || (text.startsWith("'") && text.endsWith("'") && text.length > 1)) {
    return text.slice(1, -1);
  }
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/**
 * Разбирает блок YAML-подмножества.
 * @param {Array<{indent:number, text:string, raw:string}>} lines
 * @param {number} start
 * @param {number} indent
 * @returns {[unknown, number]} значение и индекс следующей строки
 */
function parseBlock(lines, start, indent) {
  if (start >= lines.length) return [null, start];
  if (lines[start].text.startsWith('- ') || lines[start].text === '-') {
    const items = [];
    let i = start;
    while (i < lines.length && lines[i].indent === indent && (lines[i].text.startsWith('- ') || lines[i].text === '-')) {
      const rest = lines[i].text.replace(/^-\s*/, '').trim();
      if (rest) {
        items.push(parseScalar(rest));
        i += 1;
        continue;
      }
      // Элемент-карта: следующие строки с большим отступом.
      let j = i + 1;
      while (j < lines.length && (lines[j].indent <= indent || lines[j].text === '')) j += 1;
      if (j === i + 1) {
        items.push(null);
        i += 1;
        continue;
      }
      const [value, next] = parseBlock(lines, i + 1, lines[i + 1].indent);
      items.push(value);
      i = next;
    }
    return [items, i];
  }

  const map = {};
  let i = start;
  while (i < lines.length && lines[i].indent === indent) {
    const line = lines[i];
    const match = line.text.match(/^([A-Za-z_][A-Za-z0-9_.-]*)\s*:(.*)$/);
    if (!match) {
      throw new Error(`quality-policy.yaml: не понимаю строку ${i + 1}: «${line.raw.trim()}»`);
    }
    const key = match[1];
    const rest = match[2].trim();
    if (rest) {
      map[key] = parseScalar(rest);
      i += 1;
      continue;
    }
    // Пустое значение: ниже — вложенный блок с большим отступом.
    let j = i + 1;
    while (j < lines.length && lines[j].text === '') j += 1;
    if (j < lines.length && lines[j].indent > indent) {
      const [value, next] = parseBlock(lines, j, lines[j].indent);
      map[key] = value;
      i = next;
      continue;
    }
    map[key] = null;
    i += 1;
  }
  return [map, i];
}

/**
 * Разбирает текст политики.
 * @param {string} text
 * @returns {object}
 */
export function parsePolicy(text) {
  const lines = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const withoutComment = stripComment(raw);
    if (!withoutComment.trim()) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, text: withoutComment.trim(), raw });
  }
  const [value, next] = parseBlock(lines, 0, lines.length ? lines[0].indent : 0);
  if (next < lines.length) {
    const left = lines[next];
    throw new Error(
      `quality-policy.yaml: не понимаю структуру (строка ${next + 1}): «${left.raw.trim()}» — `
      + 'возможно, лишний отступ или неподдерживаемая конструкция',
    );
  }
  return value && typeof value === 'object' ? value : {};
}

let cached = null;

/**
 * Политика качества (читается один раз).
 * @param {string} [path]
 * @returns {object}
 */
export function loadPolicy(path = POLICY_PATH) {
  if (cached && path === POLICY_PATH) return cached;
  const parsed = parsePolicy(readFileSync(path, 'utf8'));
  if (path === POLICY_PATH) cached = parsed;
  return parsed;
}

/**
 * Значение по точечному пути. Отсутствующий ключ — исключение, а не undefined:
 * «нет данных» выражается значением `null`, а не пропавшим ключом.
 * @param {string} path
 * @param {object} [policy]
 * @returns {unknown}
 */
export function policyValue(path, policy = loadPolicy()) {
  const parts = String(path).split('.').filter(Boolean);
  let node = policy;
  for (const part of parts) {
    if (node === null || node === undefined || typeof node !== 'object' || !(part in node)) {
      throw new Error(`quality-policy.yaml: нет ключа «${path}»`);
    }
    node = node[part];
  }
  return node;
}

/**
 * Форматирует значение политики для текста промта.
 * @param {unknown} value
 * @returns {string}
 */
export function formatPolicyValue(value) {
  if (value === null || value === undefined) return 'нет данных';
  if (Array.isArray(value)) return value.map((item) => formatPolicyValue(item)).join(', ');
  if (typeof value === 'boolean') return value ? 'да' : 'нет';
  if (typeof value === 'number') return String(value);
  return String(value);
}

/**
 * Подставляет значения политики в шаблон `{{ключ.путь}}`.
 * Неизвестный ключ — исключение (fail-closed): молчаливая пустая строка
 * научила бы модель неверному числу.
 * @param {string} template
 * @param {object} [policy]
 * @returns {string}
 */
export function renderPolicy(template, policy = loadPolicy()) {
  return String(template).replace(/\{\{([^{}]*)\}\}/g, (_match, rawKey) => {
    const key = String(rawKey).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      throw new Error(`quality-policy.yaml: в шаблоне недопустимый ключ «${rawKey}»`);
    }
    return formatPolicyValue(policyValue(key, policy));
  });
}

/**
 * Ключи, на которые ссылается шаблон.
 * @param {string} template
 * @returns {string[]}
 */
export function policyKeysIn(template) {
  return [...String(template).matchAll(/\{\{([^{}]*)\}\}/g)]
    .map((m) => String(m[1]).trim())
    .filter((key) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key));
}

/**
 * Делит промт на два слоя: доктрину (короткая, всегда) и правила (длинная,
 * музыкальные режимы).
 *
 * Разметка — маркер `<!-- LAYER: doctrine -->` или `<!-- LAYER: rules -->` перед
 * заголовком раздела `## `. Раздел принадлежит последнему встреченному маркеру.
 * Маркеры — HTML-комментарии, модели они не видны.
 * @param {string} text
 * @returns {{doctrine:string, rules:string}}
 */
export function splitLayers(text) {
  const source = String(text);
  const parts = source.split(/^(?=##\s)/m);
  const doctrine = [];
  const rules = [];
  const push = (layer, body) => {
    if (!body) return;
    if (layer === 'doctrine') doctrine.push(body);
    else if (layer === 'rules') rules.push(body);
  };
  // Маркер задаёт слой для того, что идёт ПОСЛЕ него: хвост предыдущего
  // раздела остаётся в прежнем слое, следующие разделы — в новом.
  const re = /<!--\s*LAYER:\s*(doctrine|rules)\s*-->/;
  let layer = null;
  for (const part of parts) {
    const match = part.match(re);
    if (!match) {
      push(layer, part.trim());
      continue;
    }
    const before = part.slice(0, match.index).trim();
    const after = part.slice(match.index + match[0].length).trim();
    push(layer, before);
    layer = match[1];
    push(layer, after);
  }
  if (!doctrine.length || !rules.length) {
    throw new Error('system-monumental.md: не найдены оба слоя (нужны маркеры <!-- LAYER: doctrine --> и <!-- LAYER: rules -->)');
  }
  return { doctrine: doctrine.join('\n\n'), rules: rules.join('\n\n') };
}
