// Перенос `swing` из спеки в измеренный микротайминг `groups[].lateMs` (D-164).
//
// ЗАЧЕМ. Поле `swing` в схеме спеки было МЁРТВЫМ: checkSpec предупреждал,
// что значение «не применено», а компилятор его игнорировал. Причина честная:
// свинг — НЕ параметр движка. `.swingBy()` в Strudel 1.3.0 ДУБЛИРУЕТ события
// (D-076, проба tests/spike/swing-semantics.probe.mjs), а `.swing(x)` без
// второго аргумента — no-op. Значит, единственный верный путь — посчитать
// сдвиг самим и записать его в `.late(ms(x))`.
//
// ШКАЛА. Свинг измеряется как доля сетки (server/deepdive/audio/measure.js:318):
//
//     swing = 0.5 + mean(смещение второй доли) / длительность восьмой
//
// то есть 0.5 — прямая сетка, больше — вторая доля ПОЗЖЕ, меньше — РАНЬШЕ.
// Ровно эта шкала и ровно эта формула живут в IR-пути (src/ir/groove.js:
// swingOffset → (2·swing − 1)). Формула здесь ОДНА: зовём swingOffset, а не
// переписываем её — две копии математики разъедутся, как уже разъехались
// `.swingBy()` в промте и в компиляторе.
//
// ГДЕ ПРИМЕНЯЕТСЯ. Только к ролям-сеткам (хэты, перкуссия): кик и снейр держат
// сетку — «якорь на сетке, перкуссия гуляет» (src/ir/groove.js:190). Это
// измеренное решение репозитория, а не вкусовое.
//
// ЧТО НЕ ТРОГАЕМ. Измеренный микротайминг группы (`groups[].lateMs`) —
// истина: если он задан, свинг поверх него НЕ считается, иначе свинг
// применился бы дважды и измеренный ритм поехал бы.

import { swingOffset, barMs, MAX_OFFSET_MS } from '../../../src/ir/groove.js';
import { roleOf } from '../../../src/schemas/parts.js';
import { parseMini } from '../mini.js';

/** Прямая сетка: свинга нет. Измерено: server/deepdive/audio/measure.js:318. */
export const SWING_STRAIGHT = 0.5;

/**
 * Свинг 8-х: сетка 1/16, сдвигаются шаги 2, 6, 10, 14 — «и» каждой доли.
 * Измерено: src/ir/groove.js (swingOffset, unit = 2).
 */
export const SWING_UNIT = 2;

/**
 * Роли, у которых свинг имеет смысл: хэты и перкуссия.
 * Измерено: src/ir/groove.js:190 (swingRoles).
 */
export const SWING_ROLES = new Set(['hats', 'perc']);

/**
 * Сдвиг шага сетки из-за свинга, в миллисекундах.
 *
 * Шаг сетки 1/16 в доли такта; `swingOffset` возвращает сдвиг в долях такта,
 * `barMs` переводит доли такта в миллисекунды. Бюджет ±20 мс — тот же
 * guardrail, что в IR (src/ir/groove.js MAX_OFFSET_MS) и в карте навыков
 * (skills/groove-templates.md: offsetMs [-20, 20]).
 *
 * @param {number} step шаг сетки 1/16
 * @param {number} swing доля свинга (0.5 — прямая сетка)
 * @param {number} bpm темп трека
 * @param {number} [unit] шагов сетки на свингуемую ноту (2 = свинг 8-х)
 * @returns {number} сдвиг в миллисекундах; 0 — шаг не свингуется
 */
export function swingOffsetMs(step, swing, bpm, unit = SWING_UNIT) {
  if (!Number.isFinite(step) || !Number.isFinite(swing) || !Number.isFinite(bpm)) return 0;
  const bars = swingOffset(step, swing, unit);
  if (!bars) return 0;
  const ms = bars * barMs(bpm);
  const clamped = Math.max(-MAX_OFFSET_MS, Math.min(MAX_OFFSET_MS, ms));
  return Number(clamped.toFixed(3));
}

/**
 * Переносит свинг в группы: шаги делятся на «сетку» и «свингуемые», и
 * свингуемые уезжают в отдельную группу со своим `lateMs`.
 *
 * Одна группа может нести только ОДИН `lateMs` на все свои шаги, а свинг
 * двигает лишь часть шагов. Поэтому группа делится на две: шаги сетки
 * остаются на месте, свингуемые получают общий сдвиг.
 *
 * @param {Array<object>} groups группы партии
 * @param {{swing:number, bpm:number, unit?:number}} options
 * @returns {Array<object>} новые группы; исходный массив, если менять нечего
 */
export function applySwingToGroups(groups, { swing, bpm, unit = SWING_UNIT } = {}) {
  if (!Array.isArray(groups) || !groups.length) return groups;
  if (!Number.isFinite(swing) || swing === SWING_STRAIGHT || !Number.isFinite(bpm)) return groups;

  const out = [];
  let changed = false;
  for (const group of groups) {
    if (!group || typeof group !== 'object') {
      out.push(group);
      continue;
    }
    // Измеренный микротайминг — истина: свинг поверх него не считаем.
    if (Number.isFinite(group.lateMs) && Math.abs(group.lateMs) > 0.01) {
      out.push(group);
      continue;
    }
    const steps = Array.isArray(group.steps) ? group.steps : [];
    const straight = [];
    const swung = [];
    for (const step of steps) {
      const offset = swingOffsetMs(step, swing, bpm, unit);
      if (offset) swung.push({ step, offset });
      else straight.push(step);
    }
    if (!swung.length) {
      out.push(group);
      continue;
    }
    changed = true;
    if (straight.length) out.push({ ...group, steps: straight, lateMs: undefined });
    out.push({ ...group, steps: swung.map((item) => item.step), lateMs: swung[0].offset });
  }
  return changed ? out : groups;
}

/**
 * Группы из mini-паттерна ударной партии.
 *
 * ЗАЧЕМ. Чтобы свинг стал достижимым, модели не нужно угадывать сетку шагов:
 * она задаёт ТОЛЬКО долю свинга, а ритм остаётся библиотечным. Группы
 * собираются здесь из паттерна — детерминированно и по тем же правилам, что и
 * разбор мини-нотации (server/music/mini.js).
 *
 * БЕЗОПАСНОСТЬ. Если в паттерне есть имя сэмпла вне белого списка роли или
 * конструкция, которую сетка 1/16 не выражает (чередование `<a b>`, замедление
 * `bd/2`), группы НЕ строятся: ритм остаётся прежним. Лучше не применить
 * свинг, чем сменить рисунок ударов.
 *
 * @param {string} pattern mini-нотация ударной партии
 * @param {{allowed?:string[], gain?:number}} options
 * @returns {Array<{sample:string, steps:number[], gain:number}>|null}
 */
export function groupsFromPattern(pattern, { allowed = null, gain = 1 } = {}) {
  const text = String(pattern ?? '').trim();
  if (!text) return null;
  // Чередование и замедление сеткой 1/16 не выражаются — не рискуем.
  if (/[<>]/.test(text) || text.includes('/')) return null;
  const parsed = parseMini(text, { cycles: 1 });
  if (!parsed?.events?.length) return null;
  const allowedSet = Array.isArray(allowed) && allowed.length ? new Set(allowed) : null;
  const bySample = new Map();
  for (const event of parsed.events) {
    const value = String(event?.value ?? '').trim();
    if (!value || value === '~') continue;
    if (allowedSet && !allowedSet.has(value)) return null;
    const step = ((Math.round(event.begin * 16) % 16) + 16) % 16;
    if (!bySample.has(value)) bySample.set(value, new Set());
    bySample.get(value).add(step);
  }
  if (!bySample.size) return null;
  return [...bySample.entries()].map(([sample, steps]) => ({
    sample,
    steps: [...steps].sort((a, b) => a - b),
    gain,
  }));
}

/**
 * Переносит свинг партии в её группы — и в секционные переопределения.
 *
 * Спека НЕ мутируется: возвращается новая. Детерминизм обязателен (один и тот
 * же вход — один и тот же код), поэтому порядок обхода — по ключам объекта,
 * а массивы сохраняют порядок как есть.
 *
 * @param {object} spec спека TrackSpec
 * @returns {object} спека с перенесённым свингом
 */
export function applySwing(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const roles = spec.parts?.roles;
  if (!roles || typeof roles !== 'object') return spec;
  const bpm = spec.meta?.bpm;

  const nextRoles = {};
  let changed = false;
  for (const [id, part] of Object.entries(roles)) {
    const role = roleOf(id, part);
    const swing = part?.swing;
    const usable = SWING_ROLES.has(role)
      && Number.isFinite(swing)
      && swing !== SWING_STRAIGHT
      && Number.isFinite(bpm);
    if (!usable) {
      nextRoles[id] = part;
      continue;
    }
    let nextPart = part;
    const groups = applySwingToGroups(part.groups, { swing, bpm });
    if (groups !== part.groups) nextPart = { ...part, groups };
    if (part.sections && typeof part.sections === 'object') {
      let nextSections = part.sections;
      for (const [name, override] of Object.entries(part.sections)) {
        if (!override || typeof override !== 'object') continue;
        const swung = applySwingToGroups(override.groups, { swing, bpm });
        if (swung === override.groups) continue;
        if (nextSections === part.sections) nextSections = { ...part.sections };
        nextSections[name] = { ...override, groups: swung };
      }
      if (nextSections !== part.sections) nextPart = { ...nextPart, sections: nextSections };
    }
    if (nextPart !== part) changed = true;
    nextRoles[id] = nextPart;
  }

  if (!changed) return spec;
  return { ...spec, parts: { ...spec.parts, roles: nextRoles } };
}
