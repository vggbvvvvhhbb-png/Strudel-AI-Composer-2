import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { loadPolicy, renderPolicy, splitLayers } from './prompts/policy.js';

// Промпты подгружаются один раз при старте сервера (раздел 5 ТЗ).
const promptsDir = join(dirname(fileURLToPath(import.meta.url)), 'prompts');

function load(name) {
  return readFileSync(join(promptsDir, name), 'utf8').trim();
}

export const prompts = {
  system: load('system.md'),
  improve: load('improve.md'),
  fix: load('fix.md'),
  critic: load('critic.md'),
};

// Системный промт агента «MAXIMUM QUALITY» v2.0.
//
// ДВА СЛОЯ. `doctrine` (роль, матрица возможностей, протокол отказов, запреты,
// формат ответа) получают все режимы агента. `rules` (ресёрч, спека, конвейер
// звукорежиссуры) — только музыкальные режимы: композитор, дирижёр, охотник.
//
// ЧИСЛА НЕ В ПРОМТЕ. Коридоры приёмки, состав каталога, белый список сэмплов
// лежат в `quality-policy.yaml`; промт ссылается на них ключами `{{...}}`.
// Подстановка fail-closed: неизвестный ключ останавливает загрузку сервера,
// а не превращается в ноль (тихая подстановка научила бы модель неверному
// числу).
const monumentalTemplate = load('system-monumental.md');
const monumentalLayers = splitLayers(monumentalTemplate);

export const monumental = {
  doctrine: renderPolicy(monumentalLayers.doctrine),
  rules: renderPolicy(monumentalLayers.rules),
  full: renderPolicy(monumentalTemplate),
};

/** Политика качества — тот же источник, что и подстановка в промт. */
export const policy = loadPolicy();
