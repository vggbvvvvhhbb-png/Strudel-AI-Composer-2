// Финализация ответа агента: §5 (протокол отказов) + §7 (формат) + §8 (чек-лист).
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ ФАЙЛ. Ответ агента собирался в трёх разных местах —
// нативный цикл, текстовый план и детерминированный путь без модели, — и
// каждый раз по-своему: одна секция состояния тут, другая там, протокол
// отказов нигде. Здесь ответ проходит одну точку, где:
//   * проверяется контракт §7 и чек-лист §8;
//   * протокол отказов §5 дописывается тем, чего агент не сказал;
//   * ошибки контракта не остаются незамеченными.
//
// ЧЕСТНОСТЬ. Финализация НЕ переписывает ответ модели и не оценивает его по
// вкусу: она добавляет недостающие факты (что не сработало) и помечает
// нарушения формы. Оценка качества звука — отдельный контур (Этап 8), и его
// результат в ответ не подставляется задним числом.

import { parseAnswer, renderAnswer, validateAnswer, runChecklist } from './contract.js';
import { collectNotices } from './protocol.js';

/**
 * Ответ без модели, собранный по контракту §7.
 *
 * Путь без LLM тоже должен отвечать по формату: иначе «нет модели» означало
 * бы «нет обязательных разделов», а пользователь получал бы голый список
 * инструментов вместо ответа.
 *
 * @param {{goal?:string, observations?:Array, notices?:Array}} options
 * @returns {string}
 */
export function renderDeterministicAnswer({ goal = '', observations = [], notices = [] } = {}) {
  const sections = {};
  if (goal) sections['Обоснование'] = `План: ${goal}`;

  const codeBlocks = (observations ?? [])
    .filter((observation) => observation?.code)
    .map((observation) => observation.code);
  if (codeBlocks.length) {
    sections['Код'] = codeBlocks.map((code) => `\`\`\`\n${code}\n\`\`\``).join('\n\n');
  }

  const states = (observations ?? []).map((observation) => {
    const status = observation.ok ? (observation.degraded ? 'деградация' : 'ок') : 'не сработал';
    const reason = observation.reason ? ` — ${observation.reason}` : '';
    return `• ${observation.tool}: ${status}${reason}`;
  });
  const protocol = (notices ?? []).map((notice) => `• ${notice.text}`);
  sections['Состояние'] = [
    ...states,
    ...protocol,
    '(Ответ собран без модели: LLM недоступен или не ответил.)',
  ].join('\n');

  const urls = (observations ?? [])
    .filter((observation) => Array.isArray(observation.sources))
    .flatMap((observation) => observation.sources);
  if (urls.length) sections['Источники'] = [...new Set(urls)].join('\n');

  sections['Правки'] = 'Скажи, что поправить («сделай бас теплее») — точечная правка, без перегенерации.';
  return renderAnswer(sections);
}

/**
 * Финализирует ответ: проверяет, дополняет и собирает итог.
 *
 * @param {{
 *   answer?: string,
 *   mode?: string,
 *   observations?: Array,
 *   sources?: string[],
 *   code?: string|null,
 *   spec?: object|null,
 *   errors?: string[],
 *   acceptance?: object|null,
 *   deniedTools?: string[],
 *   answerSource?: string,
 * }} options
 * @returns {{text:string, notices:Array, contract:Array, checklist:object}}
 */
export function finalizeAnswer({
  answer = '',
  mode = 'chat',
  goal = '',
  observations = [],
  sources = [],
  code = null,
  spec = null,
  errors = [],
  acceptance = null,
  deniedTools = [],
  answerSource = 'model',
} = {}) {
  const notices = collectNotices(observations, { deniedTools, mode });
  const text = String(answer ?? '');
  const allSources = sources.length
    ? sources
    : observations.flatMap((observation) => observation?.sources ?? []);
  const contract = validateAnswer(text, { mode, sources: allSources, code, acceptance });
  const checklist = runChecklist({ text, code, spec, errors, acceptance, mode, sources: allSources });

  // Ответ без модели собирается по контракту целиком.
  if (answerSource === 'observations') {
    const rendered = renderDeterministicAnswer({ goal, observations, notices });
    return { text: rendered, addition: '', notices, contract, checklist };
  }

  // Протокол отказов дописывается только тем, чего в ответе нет: если агент
  // уже сказал «интернет недоступен» своими словами, вторая та же фраза не
  // нужна.
  const lower = text.toLowerCase();
  const missing = notices.filter((notice) => !lower.includes(notice.phrase.slice(0, 24).toLowerCase()));
  const hardErrors = contract.filter((finding) => finding.severity === 'error');
  const failedChecks = checklist.findings.filter((finding) => finding.status === 'fail');

  // Ответ модели сохраняется ДОСЛОВНО: к нему добавляется блок в конце.
  // Пересборка по секциям теряла бы текст до первого заголовка и любые
  // заголовки, которых нет в контракте.
  const additions = [];
  if (missing.length) {
    additions.push(`Протокол отказов: ${missing.map((notice) => notice.text).join('; ')}`);
  }
  if (hardErrors.length || failedChecks.length) {
    const lines = [
      ...hardErrors.map((finding) => `• ${finding.detail}`),
      ...failedChecks.map((finding) => `• ${finding.title}: ${finding.detail}`),
    ];
    additions.push(`Честная оговорка:\n${lines.join('\n')}`);
  }
  const addition = additions.length ? `\n\n---\n${additions.join('\n\n')}` : '';
  const finalText = `${text}${addition}`;

  return { text: finalText, addition, notices, contract, checklist };
}
