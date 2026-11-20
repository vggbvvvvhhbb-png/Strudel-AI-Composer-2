// Протокол отказов (§5 системного промта): что говорить пользователю, когда
// что-то пошло не так.
//
// ЗАЧЕМ. Таблица §5 жила только в промте: слова «деградация», «недоступно»
// и «модель не ответила» модель формулировала каждый раз по-своему, а иногда
// не формулировала вовсе — и пользователь получал ответ, в котором провал
// инструмента не был упомянут. Здесь словарь: ситуация → действие → фраза.
//
// ОДНА ПРАВДА. Ключи словаря совпадают с первой колонкой таблицы §5 в
// `server/prompts/system-monumental.md`, и это проверяет тест
// (tests/unit/agent-answer-contract.test.js). Промт читает человек, словарь
// исполняет код — расхождение между ними ловится, а не замечается.
//
// ЧЕСТНОСТЬ. Фраза не утешает: «интернет недоступен» значит интернет
// недоступен. Ни одно «нет данных» не превращается в ноль и ни одна
// деградация не прячется за обтекаемой формулировкой.

/**
 * Протокол отказов: ситуация → действие → что сказать пользователю.
 * Ключи совпадают с первой колонкой таблицы §5 системного промта.
 */
export const FAILURE_PROTOCOL = {
  insufficient_memory: {
    action: 'штатная деградация (лестница, 6 попыток)',
    user: 'не хватило памяти: подобраны варианты с их измеренной ценой',
  },
  worker_crashed: {
    action: 'финал',
    user: 'воркер разбора упал — вот причина и шаги диагностики',
  },
  runtime_error: {
    action: 'логировать как есть',
    user: 'ошибка воркера — показываю как есть, без маскировки',
  },
  used_fallback: {
    action: 'принять, пометить degraded',
    user: 'модель не ответила — трек собран из библиотеки',
  },
  internet_unavailable: {
    action: 'по библиотеке',
    user: 'интернет недоступен — собрано по нашей библиотеке',
  },
  rag_empty: {
    action: 'канон гармонии',
    user: 'фактов по стилю нет — собрано по канону гармонии',
  },
  qa_error: {
    action: 'не выдавать до исправления',
    user: 'приёмка звука не пройдена — показываю находку и команду исправления',
  },
  tool_not_in_mode: {
    action: 'не притворяться',
    user: 'режим не имеет этого инструмента',
  },
  tool_failed: {
    action: 'сказать прямо',
    user: 'инструмент не сработал',
  },
};

/**
 * Фраза пользователю по ситуации.
 *
 * @param {string} situation ключ протокола
 * @param {object} [context] детали (инструмент, причина, режим, коды)
 * @returns {string}
 */
export function failureNotice(situation, context = {}) {
  const entry = FAILURE_PROTOCOL[situation];
  if (!entry) return '';
  const details = [];
  if (context.tool) details.push(`инструмент: ${context.tool}`);
  if (context.mode) details.push(`режим: ${context.mode}`);
  if (context.reason) details.push(`причина: ${String(context.reason).slice(0, 200)}`);
  if (Array.isArray(context.codes) && context.codes.length) details.push(`коды: ${context.codes.join(', ')}`);
  if (Array.isArray(context.tool) && context.tool.length) details.push(`инструмент: ${context.tool.join(', ')}`);
  return details.length ? `${entry.user} (${details.join('; ')})` : entry.user;
}

/**
 * Структурные факты из результата инструмента.
 *
 * Зачем отдельная функция: протокол отказов должен опираться на ФАКТЫ
 * (`usedFallback`, `available`), а не разбирать текст резюме. Текст — это
 * форматирование, и оно меняется.
 *
 * @param {string} tool идентификатор инструмента
 * @param {object} result результат инструмента
 * @returns {object}
 */
export function factsFromResult(tool, result) {
  const facts = {};
  if (!result || typeof result !== 'object') return facts;
  if (result.usedFallback !== undefined) facts.usedFallback = Boolean(result.usedFallback);
  if (result.available !== undefined) facts.available = Boolean(result.available);
  if (result.degraded !== undefined) facts.degraded = Boolean(result.degraded);
  if (result.ok !== undefined) facts.failed = !result.ok;
  if (tool === 'library_search') {
    const hits = result.hits ?? result.banks ?? [];
    facts.empty = !Array.isArray(hits) || hits.length === 0;
  }
  if (tool === 'style_constants') {
    // Откуда взялись константы — из кэша или только что записаны. Это разные
    // ситуации для пользователя: «из кэша» — работа не повторяется.
    facts.fromCache = Boolean(result.cached);
    facts.hasConstants = Boolean(result.constants);
    facts.style = result.style ?? null;
  }
  if (Array.isArray(result.qaErrorCodes) && result.qaErrorCodes.length) {
    facts.qaErrorCodes = result.qaErrorCodes;
  }
  if (tool === 'audio_acceptance') {
    // Приёмка — измерение, а не мнение: её результат идёт в чек-лист §8 и в
    // секцию «Приёмка» ответа. Без неё пункт остаётся «нет данных».
    facts.acceptance = result.acceptance ?? null;
    facts.acceptancePassed = result.passed ?? null;
  }
  return facts;
}

/**
 * Реальные источники из результата инструмента.
 *
 * Только эти URL можно показывать пользователю: §7.6 требует «только реальные
 * URL, вернувшиеся инструментами», а §6.1 запрещает выдумывать источники.
 *
 * @param {string} tool идентификатор инструмента
 * @param {object} result результат инструмента
 * @returns {string[]}
 */
export function sourcesFromResult(tool, result) {
  if (!result || typeof result !== 'object') return [];
  if (tool === 'web_search') {
    return (result.results ?? []).map((item) => item?.url).filter((url) => typeof url === 'string' && url);
  }
  if (tool === 'web_fetch') {
    return typeof result.source === 'string' && result.source ? [result.source] : [];
  }
  if (tool === 'style_constants') {
    // Источники констант — реально посещённые URL: модель положила их в кэш
    // после ресёрча, и §7.6 разрешает показывать именно их.
    const sources = result.constants?.sources;
    return Array.isArray(sources) ? sources.filter((url) => typeof url === 'string' && url) : [];
  }
  return [];
}

/**
 * Собирает фразы протокола по наблюдениям.
 *
 * Возвращает объекты, а не строки: у каждой заметки есть КЛЮЧ (ситуация) и
 * сама фраза. Ключ нужен, чтобы не повторять то, что агент уже сказал своими
 * словами, а фраза — чтобы сравнивать с ответом.
 *
 * @param {Array<{tool:string, ok?:boolean, degraded?:boolean, reason?:string, facts?:object}>} observations
 * @param {{deniedTools?:string[], mode?:string}} [context]
 * @returns {Array<{situation:string, phrase:string, text:string}>}
 */
export function collectNotices(observations = [], context = {}) {
  const notices = [];
  const push = (situation, extra = {}) => {
    const entry = FAILURE_PROTOCOL[situation];
    if (!entry) return;
    notices.push({
      situation,
      phrase: entry.user,
      text: failureNotice(situation, extra),
    });
  };

  for (const observation of observations) {
    const facts = observation?.facts ?? {};
    if (facts.usedFallback) {
      push('used_fallback', { tool: observation.tool });
      continue;
    }
    if (facts.available === false) {
      push('internet_unavailable', { tool: observation.tool, reason: observation.reason });
      continue;
    }
    if (facts.empty && observation.tool === 'library_search') {
      push('rag_empty');
      continue;
    }
    if (Array.isArray(facts.qaErrorCodes) && facts.qaErrorCodes.length) {
      push('qa_error', { codes: facts.qaErrorCodes });
      continue;
    }
    if (facts.failed) {
      push('tool_failed', { tool: observation.tool, reason: observation.reason });
    }
  }
  const denied = Array.isArray(context.deniedTools) ? context.deniedTools : [];
  if (denied.length) {
    push('tool_not_in_mode', { tool: denied, mode: context.mode });
  }

  const seen = new Set();
  return notices.filter((notice) => {
    if (seen.has(notice.situation)) return false;
    seen.add(notice.situation);
    return true;
  });
}
