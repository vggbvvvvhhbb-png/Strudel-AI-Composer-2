// Смысловые ограничения канонической TrackSpec. Форму проверяет единая Zod-схема.
import { TrackSpecSchema } from '../../../src/schemas/track-spec.schema.js';
import { roleOf } from '../../../src/schemas/parts.js';
import { SWING_ROLES } from './swing.js';

export const MIN_BARS = 16;
export const MAX_BARS = 96;

// Сохранённый публичный экспорт; новая запись тональности — Cmin, а не c:minor.
export function parseSpecKey(key) {
  const match = String(key ?? '').match(/^([A-G])([#b]?)([a-z]*)$/);
  return match ? { root: `${match[1]}${match[2]}`.toLowerCase(), mode: match[3] || 'major' } : null;
}

/** Возвращает прежний формат {ok, errors, warnings, spec}, без нормализации старой формы. */
export function checkSpec(raw) {
  const errors = [];
  const warnings = [];
  const parsed = TrackSpecSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push(`${issue.path.join('.') || 'спека'}: ${issue.message}`);
    }
    return { ok: false, errors, warnings, spec: null };
  }

  const spec = parsed.data;
  const sections = spec.structure.sections;
  const roles = spec.parts.roles;
  const total = sections.reduce((sum, section) => sum + section.cycles, 0);
  if (total < MIN_BARS) errors.push(`structure.sections: ${total} тактов — меньше минимума ${MIN_BARS}`);
  if (total > MAX_BARS) errors.push(`structure.sections: ${total} тактов — больше максимума ${MAX_BARS}`);
  if (!sections.length) errors.push('structure.sections: трек не содержит секций');

  // activeIn ссылается на имя: партия активна во всех одноимённых секциях.
  const names = new Set(sections.map((section) => section.name));

  // Ключ записи — идентификатор партии (D-100), а не роль.
  for (const [id, part] of Object.entries(roles)) {
    if (!part.activeIn.length) warnings.push(`parts.roles.${id}.activeIn: партия не играет ни в одной секции`);
    // Свинг в коде выразить нечем: `.swingBy()` в Strudel 1.3.0 ДУБЛИРУЕТ
    // события (16 хэтов → 24), а `.swing(x)` без второго аргумента — no-op
    // (D-076, проба tests/spike/swing-semantics.probe.mjs). Свинг — это
    // измеренный микротайминг, то есть groups[].lateMs, и переносит его
    // компилятор (applySwing, D-164). Предупреждение нужно только там, где
    // переносить НЕЧЕГО: сетки шагов нет или роль не держит сетку.
    const hasGroups = Boolean(part.groups?.length);
    if (typeof part.swing === 'number' && part.swing > 0.001) {
      if (!hasGroups) {
        warnings.push(
          `parts.roles.${id}.swing: значение swing не применено — микротайминг задаётся через groups[].lateMs `
          + '(D-076: .swingBy() в Strudel 1.3.0 дублирует события, .swing(x) — no-op)',
        );
      } else if (!SWING_ROLES.has(roleOf(id, part))) {
        warnings.push(
          `parts.roles.${id}.swing: значение swing не применено — свинг переносится в lateMs только ролей `
          + `${[...SWING_ROLES].join(', ')} (D-164); роль партии — «${roleOf(id, part)}»`,
        );
      }
    }
    for (const [index, name] of part.activeIn.entries()) {
      if (!names.has(name)) errors.push(`parts.roles.${id}.activeIn.${index}: секции «${name}» нет`);
      if (part.activeIn.indexOf(name) !== index) {
        errors.push(`parts.roles.${id}.activeIn.${index}: повтор секции «${name}»`);
      }
    }
  }
  sections.forEach((section, index) => {
    if (!Object.values(roles).some((part) => part.activeIn.includes(section.name))) {
      warnings.push(`structure.sections.${index}: секция «${section.name}» без партий`);
    }
  });

  return { ok: errors.length === 0, errors, warnings, spec: errors.length ? null : spec };
}

/** Сохранённый экспорт: гармония секции теперь является её строковым полем. */
export function progressionForSection(spec, index) {
  const parsed = TrackSpecSchema.parse(spec);
  return parsed.structure.sections[index]?.harmony ?? null;
}
