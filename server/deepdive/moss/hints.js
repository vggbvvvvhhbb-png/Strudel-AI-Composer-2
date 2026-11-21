// Маппинг слов модели → кандидаты на правку.
//
// ЗАЧЕМ ЭТОТ СЛОЙ. Модель отвечает словами («muddy low end», «boomy
// bass»). Циклу рефайна нужны ТИПИЗИРОВАННЫЕ операции. Между словами и
// операциями стоит эвристика: она переводит проблему в конкретный кандидат
// на правку (слой, партия, тип фильтра), а значение — уже по измерениям.
//
// ГРАНИЦА ОТВЕТСТВЕННОСТИ. Эвристика НЕ решает, что делать. Она только
// переводит слова в кандидата и объясняет, что предлагает. Решение и
// проверку по измерениям по-прежнему принимает белый список операций
// (server/deepdive/refine/ops.js): если измерение не подтверждает правку —
// операция отклоняется с причиной.
//
// ПОЧЕМУ НЕ ЧИСЛА. Проблема «мутный низ» — это не «срезать 40 Гц». 40 Гц
// берётся из измеренной сетки полос, а не из текста модели.

/**
 * Правила распознавания проблем микса.
 *
 * `layer` — слой, к которому относится проблема; `filter` — тип среза,
 * если проблема про него; `bands` — полосы, которые проблема затрагивает.
 */
export const MIX_ISSUE_RULES = [
  {
    id: 'boomy-low',
    match: /\b(boomy|bloated|bloat|muddy|muffled|rumbling|low end is heavy|мутн\w*|бух\w*|гул\w*)/i,
    layer: 'bass',
    direction: 'cut-low',
    filter: 'hpf',
    bands: ['sub', 'low'],
    note: 'избыточный низ: кандидат — срез низа на партии баса',
  },
  {
    id: 'thin-low',
    match: /\b(thin|weak low|no low end|lack of low end|little low|мало низа|пуст\w* низ|нет низа)/i,
    layer: 'bass',
    direction: 'boost-low',
    note: 'не хватает низа: кандидат — подъём громкости партии баса',
  },
  {
    id: 'harsh-highs',
    match: /\b(harsh|sibilan\w*|shrill|glaring|edgy highs|резк\w*|свистящ\w*|шуршащ)/i,
    layer: 'other',
    direction: 'cut-high',
    filter: 'lpf',
    bands: ['high', 'highMid'],
    note: 'резкие верха: кандидат — срез верха на партииother',
  },
  {
    id: 'no-width',
    match: /\b(mono|narrow|no stereo|lack of stereo width|lacks width|узк\w*|нет ширин|моно)/i,
    layer: 'other',
    direction: 'width',
    note: 'нет ширины: кандидат — панорама недоступна в белом списке, правка не применяется',
  },
  {
    id: 'clipping',
    match: /\b(clipp?ing|distort\w*|overload|перегруз)/i,
    layer: 'mix',
    direction: 'level',
    note: 'перегруз: кандидат — снижение громкости слоя',
  },
  {
    id: 'flat-dynamics',
    match: /\b(flat|compressed|no dynamics|narrow dynamics|линейн\w*|плоск\w*|однообразн)/i,
    layer: 'mix',
    direction: 'dynamics',
    note: 'плоская динамика: кандидат — динамика групп ударных',
  },
];

/** Партии слоя, которые есть в плане (то, к чему вообще можно примениться). */
function rolesOfLayer(plan, layer) {
  const names = {
    drums: ['kick', 'snare', 'hats', 'perc', 'fx'],
    bass: ['bass', 'sub'],
    other: ['chords', 'pad', 'lead', 'arp', 'texture'],
  }[layer] ?? [];
  const roles = Object.keys(plan?.parts?.roles ?? {});
  return roles.filter((role) => names.includes(role));
}

/**
 * Подсказки из оценки MOSS: слова → кандидаты на правку.
 *
 * @param {object} assessment нормализованная оценка (см. assessment.js)
 * @param {object} [options] {plan} — план нужен, чтобы назвать партии слоя
 * @returns {Array<{id:string, layer:string, direction:string, filter?:string, roles:string[], evidence:string, measured:false}>}
 */
export function deriveMixHints(assessment, { plan = null } = {}) {
  const issues = assessment?.semantic?.mix_issues ?? [];
  if (!Array.isArray(issues) || !issues.length) return [];

  const hints = [];
  const seen = new Set();
  for (const raw of issues) {
    const text = String(raw);
    for (const rule of MIX_ISSUE_RULES) {
      if (!rule.match.test(text)) continue;
      if (seen.has(rule.id)) continue;
      seen.add(rule.id);
      const roles = plan ? rolesOfLayer(plan, rule.layer) : [];
      hints.push({
        id: rule.id,
        layer: rule.layer,
        direction: rule.direction,
        ...(rule.filter ? { filter: rule.filter } : {}),
        ...(rule.bands ? { bands: rule.bands } : {}),
        // Партии, к которым правка применима в этом плане. Пустой список —
        // значит, применить нечего (например, партии баса в плане нет).
        roles,
        note: rule.note,
        evidence: text,
        // Подсказка — словесная оценка модели, а не измерение.
        measured: false,
      });
      break;
    }
  }
  return hints;
}

/**
 * Подсказки в виде, пригодном для payload модели: без пустых списков и без
 * «измеренных» формулировок.
 */
export function hintsForPayload(hints) {
  return (hints ?? []).map((hint) => ({
    issue: hint.id,
    layer: hint.layer,
    direction: hint.direction,
    ...(hint.filter ? { filter: hint.filter } : {}),
    ...(hint.roles?.length ? { roles: hint.roles } : {}),
    evidence: hint.evidence,
    note: 'словесная оценка модели; значение операции — только по измерениям',
  }));
}
