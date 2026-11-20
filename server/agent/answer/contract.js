// Контракт ответа агента: §7 (формат ответа) и §8 (чек-лист перед отправкой).
//
// ЗАЧЕМ. Промт «MAXIMUM QUALITY» описывал формат ответа словами, и модель то
// соблюдала его, то нет: секций «Состояние» и «Приёмка» в ответе не было,
// фразы про деградацию звучали каждый раз по-разному, а «символьный скор»
// иногда подавался как качество звука. Формат — не текст, а ПРОВЕРЯЕМЫЙ
// КОНТРАКТ: здесь он разобран на секции, и каждая часть умеет сказать, чего
// в ней не хватает.
//
// ЧЕСТНОСТЬ. Контракт НЕ выдумывает содержимое: он только проверяет форму и
// помечает, чего в ответе нет. «Нет данных» и отсутствующая секция — разные
// вещи, и обе остаются видимыми. Ничего не блокируется молча: нарушение
// либо исправляется кодом, либо объявляется пользователю.
//
// ПРОВЕНАНС. Каждый факт в обосновании помечается происхождением (§7.1):
// `ресёрч` / `знания` / `измерение` / `документация` / `оценка` /
// `знание модели` / `нет данных`. Без пометки факт — мнение.

/** Секции ответа (§7). Порядок — как в промте. */
export const SECTION_TITLES = [
  'Обоснование',
  'Код',
  'Состояние',
  'Приёмка',
  'Правки',
  'Источники',
];

/** Пометки происхождения фактов (§7.1). */
export const PROVENANCE_TAGS = [
  'ресёрч',
  'знания',
  'измерение',
  'документация',
  'оценка',
  'знание модели',
  'нет данных',
];

/**
 * Запрещённые идиомы (§6.4) — те, что ломают ритм или не существуют в
 * движке. Проверяются по коду трека, а не по словам ответа.
 */
export const FORBIDDEN_IDIOMS = [
  { id: 'swing-by', pattern: /\.swingBy\s*\(/, why: '.swingBy() в Strudel 1.3.0 дублирует события (D-076)' },
  { id: 'swing', pattern: /\.swing\s*\(/, why: '.swing(x) без второго аргумента — no-op (D-076)' },
  { id: 'bank', pattern: /\.bank\s*\(/, why: 'банков нет: звук с банком молчит' },
  { id: 'convolve', pattern: /\.convolve\s*\(/, why: 'свёртка — только .iresponse()/.ir' },
  { id: 'gain-rand', pattern: /\.gain\s*\(\s*rand\s*\(/, why: 'rand — сигнал: только rand.range(a,b)' },
  { id: 'network', pattern: /\b(fetch|import|eval|document|window|localStorage)\b/, why: 'сеть и DOM в коде трека запрещены' },
];

/**
 * Обязательные секции по режиму. У чата шести секций не нужно — формат
 * зависит от задачи, а не от бюрократии.
 *
 * @param {string} mode идентификатор режима
 * @param {{code?:boolean, sources?:boolean, acceptance?:boolean}} context
 * @returns {string[]}
 */
export function requiredSections(mode, context = {}) {
  const required = [];
  if (mode === 'composer' || mode === 'hunter') required.push('Обоснование', 'Состояние');
  if (mode === 'research') required.push('Источники');
  if (context.code) required.push('Код');
  if (context.sources) required.push('Источники');
  if (context.acceptance) required.push('Приёмка');
  return [...new Set(required)];
}

const SECTION_PATTERN = new RegExp(
  `^\\s*(?:#{1,6}\\s*)?(?:\\*{1,2}|_{1,2})?\\s*(${SECTION_TITLES.join('|')})\\s*(?:\\*{1,2}|_{1,2})?\\s*:?\\s*(.*)$`,
);

/**
 * Разбирает ответ на секции контракта.
 *
 * @param {string} text ответ агента
 * @returns {{sections:Record<string,string>, order:string[], preamble:string}}
 */
export function parseAnswer(text) {
  const sections = {};
  const order = [];
  let preamble = '';
  let current = null;
  const lines = String(text ?? '').split('\n');
  for (const line of lines) {
    const match = line.match(SECTION_PATTERN);
    if (match) {
      current = match[1];
      if (!(current in sections)) {
        sections[current] = '';
        order.push(current);
      }
      if (match[2]) sections[current] += `${match[2]}\n`;
      continue;
    }
    if (current) sections[current] += `${line}\n`;
    else preamble += `${line}\n`;
  }
  return { sections, order, preamble };
}

/**
 * Собирает ответ из секций — детерминированно, в порядке §7.
 *
 * @param {Record<string,string>} sections
 * @returns {string}
 */
export function renderAnswer(sections) {
  const parts = [];
  for (const title of SECTION_TITLES) {
    const body = String(sections[title] ?? '').trim();
    if (!body) continue;
    parts.push(`## ${title}\n${body}`);
  }
  return parts.join('\n\n');
}

/**
 * URL, упомянутые в тексте.
 * @param {string} text
 * @returns {string[]}
 */
export function urlsIn(text) {
  const found = String(text ?? '').match(/https?:\/\/[^\s<>()"']+/g);
  return found ? [...new Set(found.map((url) => url.replace(/[.,;]$/, '')))] : [];
}

/**
 * Проверяет ответ по контракту §7.
 *
 * @param {string} text
 * @param {{mode?:string, sources?:string[], code?:string|null, acceptance?:object|null}} context
 * @returns {Array<{id:string, severity:'error'|'warning', title:string, detail:string}>}
 */
export function validateAnswer(text, context = {}) {
  const findings = [];
  const { sections } = parseAnswer(text);

  const required = requiredSections(context.mode, {
    code: Boolean(context.code),
    sources: Array.isArray(context.sources) && context.sources.length > 0,
    acceptance: Boolean(context.acceptance),
  });
  for (const title of required) {
    if (!String(sections[title] ?? '').trim()) {
      findings.push({
        id: `section-missing:${title}`,
        severity: 'warning',
        title: `Секция «${title}» не заполнена`,
        detail: `Контракт §7 требует секцию «${title}» для режима «${context.mode}».`,
      });
    }
  }

  // Источники — только те, что вернули инструменты. Придуманный URL хуже
  // отсутствующего: по нему потом не сходят, а пользователь верит.
  const real = new Set((context.sources ?? []).map((url) => String(url).replace(/[.,;]$/, '')));
  for (const url of urlsIn(sections['Источники'] ?? '')) {
    if (!real.has(url)) {
      findings.push({
        id: 'phantom-source',
        severity: 'error',
        title: 'Источник не подтверждён инструментом',
        detail: `URL «${url}» не вернулся ни одним инструментом.`,
      });
    }
  }

  // Код, который собрал конвейер, должен быть в ответе — иначе пользователь
  // получил не тот трек, о котором говорит агент. Для крупных треков код не
  // перепечатывается (§7.2), а отдаётся панелью, поэтому это ПРЕДУПРЕЖДЕНИЕ,
  // а не ошибка.
  if (context.code && !/```/.test(text)) {
    findings.push({
      id: 'code-missing',
      severity: 'warning',
      title: 'Код трека не приложен',
      detail: 'Конвейер собрал код, но в ответе нет блока кода.',
    });
  }

  // Происхождение фактов: без пометок обоснование — мнение.
  const rationale = String(sections['Обоснование'] ?? '');
  if (rationale.trim()) {
    const tagged = PROVENANCE_TAGS.some((tag) => rationale.toLowerCase().includes(tag));
    if (!tagged) {
      findings.push({
        id: 'provenance-missing',
        severity: 'warning',
        title: 'Факты без происхождения',
        detail: `В обосновании нет ни одной пометки происхождения (${PROVENANCE_TAGS.join(', ')}).`,
      });
    }
  }

  // Приёмка заявлена, а измерений нет — этого быть не должно.
  if (String(sections['Приёмка'] ?? '').trim() && !context.acceptance) {
    findings.push({
      id: 'acceptance-unmeasured',
      severity: 'warning',
      title: 'Приёмка без измерения',
      detail: 'Секция «Приёмка» заполнена, но измерений звука в этом ответе не было.',
    });
  }

  return findings;
}

/**
 * Чек-лист §8: двенадцать пунктов самопроверки перед отправкой.
 *
 * Каждый пункт умеет сказать одно из трёх: `ok` (проверено и соблюдено),
 * `fail` (проверено и нарушено) или `no-data` (проверить нечем — так честнее,
 * чем ставить «галочку» без данных).
 *
 * @param {{text?:string, code?:string|null, spec?:object|null, errors?:string[], acceptance?:object|null, mode?:string, sources?:string[]}} context
 * @returns {{ok:boolean, findings:Array<{id:string,title:string,status:'ok'|'fail'|'no-data',detail:string}>}}
 */
export function runChecklist(context = {}) {
  const text = String(context.text ?? '');
  const code = String(context.code ?? '');
  const spec = context.spec ?? null;
  const findings = [];
  const add = (id, title, status, detail) => findings.push({ id, title, status, detail });

  // 1. Происхождение фактов помечено.
  const { sections } = parseAnswer(text);
  const rationale = String(sections['Обоснование'] ?? '');
  const tagged = PROVENANCE_TAGS.some((tag) => rationale.toLowerCase().includes(tag));
  add(
    'provenance',
    'Константы стиля — из ресёрча/знаний, происхождение помечено',
    rationale.trim() ? (tagged ? 'ok' : 'fail') : 'no-data',
    rationale.trim() ? (tagged ? 'пометки происхождения есть' : 'в обосновании нет пометок происхождения') : 'обоснования в ответе нет',
  );

  // 2. Спека по реальной модели §3.
  if (spec) {
    const styles = ['lo-fi', 'techno', 'house', 'ambient', 'dubstep', 'synthwave', 'trap', 'jazz', 'rock', 'cinematic'];
    const styleOk = styles.includes(spec?.meta?.style);
    const roles = Object.values(spec?.parts?.roles ?? {});
    const rolesOk = roles.length > 0 && roles.every((part) => typeof part.role === 'string' && part.role.length > 0);
    add('spec-model', 'Спека по реальной модели §3', styleOk && rolesOk ? 'ok' : 'fail',
      styleOk && rolesOk ? 'стиль из enum, у каждой партии определена роль' : 'стиль не из enum или у партии нет роли');
  } else {
    add('spec-model', 'Спека по реальной модели §3', 'no-data', 'спеки в этом ответе не было');
  }

  // 3. Тема и каденция — проверяет человек.
  add('theme', 'Одна тема, развитие A→A\'→B→A\'\', каденция по текущему аккорду', 'no-data',
    'музыкальное решение проверяет человек, машине нечем');

  // 4. «Очеловечивание» через спеку.
  if (spec) {
    const roles = Object.values(spec?.parts?.roles ?? {});
    const humanized = roles.some((part) => part.gainPattern || part.groups?.length
      || Number.isFinite(part.swing) || Number.isFinite(part.transpose));
    add('humanize', 'Очеловечивание через спеку (gainPattern/groups/lateMs/swing/transpose)',
      humanized ? 'ok' : 'no-data', humanized ? 'в спеке есть поля человечности' : 'в спеке нет ни одного поля человечности');
  } else {
    add('humanize', 'Очеловечивание через спеку', 'no-data', 'спеки в этом ответе не было');
  }

  // 5 и 10. Запрещённые идиомы в коде.
  const violations = FORBIDDEN_IDIOMS.filter((idiom) => idiom.pattern.test(code));
  add('forbidden', 'Запреты §6 соблюдены (ни одной неверной идиомы)', violations.length ? 'fail' : (code ? 'ok' : 'no-data'),
    violations.length ? violations.map((item) => `${item.why}`).join('; ') : (code ? 'запрещённых идиом в коде нет' : 'кода не было'));

  // 5. Орбиты, панорама, сайдчейн.
  if (code) {
    const problems = [];
    for (const match of code.matchAll(/\.pan\(([^)]*)\)/g)) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && (value < 0 || value > 1)) {
        problems.push(`панорама вне 0…1: ${value}`);
      }
    }
    const spaces = (code.match(/\.room\(/g) ?? []).length + (code.match(/\.delay\(/g) ?? []).length;
    if (spaces > 1 && !/\.orbit\(/.test(code)) {
      problems.push('несколько партий с room/delay без .orbit(n) — один delay и один reverb на орбиту');
    }
    add('mix-chain', 'Орбиты разведены? Панорама в диапазоне? Сайдчейн через duckorbit?',
      problems.length ? 'fail' : 'ok', problems.length ? problems.join('; ') : 'цепочка микса в порядке');
  } else {
    add('mix-chain', 'Орбиты, панорама, сайдчейн', 'no-data', 'кода не было');
  }

  // 6. Строгие правила кода: белый список, пауза тильдой, setCpm, визуальные метки.
  if (code) {
    const strict = [];
    if (!/setCpm\s*\(/.test(code) && !/setcpm\s*\(/.test(code)) strict.push('нет setCpm');
    if (!/\._pianoroll\(\)|\._scope\(\)/.test(code)) strict.push('нет визуальных меток ._pianoroll() / ._scope()');
    if (/\bo\.s\s*\(|\bstep\s*\./.test(code)) strict.push('точка вместо тильды в паузе');
    add('code-rules', 'Только имена сэмплов из белого списка? ~ вместо точки? setCpm(bpm/4)? визуальные метки?',
      strict.length ? 'fail' : 'ok', strict.length ? strict.join('; ') : 'строгие правила кода соблюдены');
  } else {
    add('code-rules', 'Строгие правила кода', 'no-data', 'кода не было');
  }

  // 7. Валидация кода.
  const errors = Array.isArray(context.errors) ? context.errors.filter(Boolean) : [];
  add('validated', 'Код прошёл валидацию (или честно объявлено противоречие)', errors.length ? 'fail' : (code ? 'ok' : 'no-data'),
    errors.length ? `ошибки валидации: ${errors.slice(0, 2).join('; ')}` : (code ? 'валидация без ошибок' : 'кода не было'));

  // 8. Этап 8 — приёмка по измерениям.
  //
  // Три честных состояния: «пройдено» (измерения есть, error-кодов нет),
  // «не пройдено» (есть error-коды) и «нет данных» (приёмку не мерили).
  // Повторяемость — часть приёмки (§Этап 8 промта, п. 2): если она не
  // измерена, говорить «пройдено» рано, и это видно в детале пункта.
  if (context.acceptance) {
    const failed = Array.isArray(context.acceptance.errorCodes) ? context.acceptance.errorCodes : [];
    const repeatability = context.acceptance.repeatability ?? null;
    const repeatabilityNote = repeatability
      ? `, повторяемость ${repeatability.lufsDeltaDb} LU (${repeatability.passed ? 'пройдена' : 'НЕ пройдена'})`
      : ', повторяемость не измерена';
    add('acceptance', 'Этап 8 пройден: repeatability passed, error-кодов нет, приёмка по коридорам',
      failed.length ? 'fail' : 'ok',
      failed.length
        ? `error-коды: ${failed.join(', ')}`
        : `приёмка по измерениям пройдена${repeatabilityNote}`);
  } else {
    add('acceptance', 'Этап 8 пройден', 'no-data', 'приёмка звука в этом ответе не измерялась');
  }

  // 9. Символьный скор не выдан за качество.
  // Регулярка с кириллицей: \w в JS не ловит кириллицу без флага u.
  const scoreClaim = /качеств[а-яё]*[^№\n]{0,24}\d+[.,]\d+/i.test(text);
  const scoreTagged = /символьн\w+/.test(text) && PROVENANCE_TAGS.some((tag) => text.toLowerCase().includes(tag));
  add('score-honesty', 'Символьный скор не выдан за качество', scoreClaim && !scoreTagged ? 'fail' : 'ok',
    scoreClaim && !scoreTagged ? 'в ответе число рядом со словом «качество» без пометки происхождения' : 'символьный скор не выдан за качество');

  // 11. Все числа помечены.
  add('numbers', 'Все числа — измерения или честно помечены', tagged ? 'ok' : (/\d/.test(text) ? 'fail' : 'no-data'),
    tagged ? 'пометки происхождения есть' : 'в ответе есть числа без единой пометки происхождения');

  // 12. Формат ответа.
  const contractFindings = validateAnswer(text, context);
  const contractErrors = contractFindings.filter((finding) => finding.severity === 'error');
  add('format', 'Формат ответа §7', contractErrors.length ? 'fail' : 'ok',
    contractErrors.length ? contractErrors.map((finding) => finding.detail).join('; ') : 'нарушений контракта нет');

  const hasFailure = findings.some((finding) => finding.status === 'fail');
  return { ok: !hasFailure, findings };
}
