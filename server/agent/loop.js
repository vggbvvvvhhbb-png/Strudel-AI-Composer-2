// Агентный цикл: план → вызов инструмента → наблюдение → ответ.
//
// НАСТОЯЩИЙ ЦИКЛ, А НЕ ДЕКОРАЦИЯ. Модель выбирает инструменты, мы их
// выполняем, результат возвращаем модели, и она решает дальше. У донора
// (.scratch/shveyka-igolka) настоящего tool-calling нет: там поиск по
// tool_calls/tool_choice/function_call даёт ноль совпадений, «инструменты»
// зашиты в конвейер. Здесь цикл наш.
//
// ЧТО ОТДАЁТСЯ НАРУЖУ. Генератор событий: панель студии показывает шаги
// отдельно от текста ответа, поэтому события раздельные:
//   plan        — план и его источник (модель или эвристика)
//   tool_start  — начало вызова инструмента
//   tool_end    — результат вызова (ок / деградация / ошибка)
//   text        — кусок текста ответа
//   usage       — потраченные токены и деньги
//   done        — итог: ответ, что сработало, что задеградировало
//   error       — непоправимая ошибка
//
// ЧЕСТНОСТЬ. Если инструмент не сработал — это попадает и в наблюдение, и в
// ответ. Если LLM недоступен, агент не падает: план строится эвристикой,
// ответ собирается из наблюдений.

// Роутер импортируется как пространство имён: новый нативный путь
// (completeChatTools) появился позже старого контура, и в тестах роутер
// подменяется моком без него. Проверка «функция есть» вместо жёсткого
// импорта оставляет оба пути работоспособными.
import * as llm from '../llm/router.js';
import { estimateUsage } from '../llm/usage.js';
import { recordUsage, usageSummary } from '../stats.js';

import { SessionGuard } from './guard.js';
import { heuristicPlan, parsePlan } from './navigator.js';
import { modeById } from './modes.js';
import { answerMessages, plannerMessages } from './prompts.js';
import { runTool } from './tools.js';
import { runNativeAgent } from './native.js';
import { catalogVersion } from './library.js';
import { TtlLruCache, cacheKey, isCacheable } from './cache.js';
import { finalizeAnswer, renderDeterministicAnswer } from './answer/finalize.js';
import { validateAnswer, runChecklist } from './answer/contract.js';
import { matchCachedStyle, cachedStyleSummary } from './research/cache-probe.js';
import { cacheFilePath } from './research/constants.js';
import { factsFromResult, sourcesFromResult } from './answer/protocol.js';

const { completeChat, streamChat } = llm;

/**
 * Функция нативных вызовов, если она есть в роутере.
 *
 * Доступ обёрнут в try/catch намеренно: в тестах роутер подменяется моком,
 * где такой функции нет, а строгий мок выбрасывает ошибку при обращении к
 * неизвестному экспорту. Отсутствие функции — это не поломка, а признак
 * запасного пути (текстовый план).
 *
 * @returns {Function|null}
 */
function nativeToolCaller() {
  try {
    const fn = llm.completeChatTools;
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

const answerCache = new TtlLruCache({ max: 100, ttlMs: 6 * 60 * 60 * 1000 });

/**
 * Обычный объект (не массив и не null)?
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Определяет режим по словам в запросе, если клиент его не задал.
 *
 * ПОРЯДОК ПРОВЕРКИ — ПО ЦЕЛИ, А НЕ ПО ПЕРВОМУ СОВПАДЕНИЮ. Запрос гайда
 * «найди в интернете, что такое phonk drift, и сделай бит в этом стиле» содержит
 * и поиск, и композицию. Раньше побеждал поиск, и агент оставался в ресёрче без
 * инструментов компиляции — то есть половину запроса выполнить не мог. Цель
 * такого запроса — бит, а поиск лишь подготовительный шаг, поэтому побеждает
 * композитор.
 *
 * @param {string} prompt
 * @returns {string}
 */
export function detectMode(prompt) {
  const text = String(prompt || '').toLowerCase();
  const wantsResearch = /(найди|поищи|загугли|что такое|в интернете|источник|статья)/.test(text);
  const wantsDirector = /(поменяй|замени|сделай (тише|громче|мрачн|светлее)|правк|тембр|микс)/.test(text);
  const wantsComposition = /(сделай|собери|создай|напиши|бит|трек|компози)/.test(text);
  const wantsHunter = /(редк|необычн|странн|экзотич).{0,40}(звук|сэмпл|удар)|(редкий|необычный|странный).{0,20}(звук|сэмпл)/.test(text);
  if (wantsHunter) return 'hunter';
  if (wantsComposition && !wantsDirector) return 'composer';
  if (wantsResearch) return 'research';
  if (wantsDirector) return 'director';
  return 'chat';
}

/**
 * Результат приёмки из наблюдений.
 *
 * Приёмку измеряет один инструмент (`audio_acceptance`). Берём последнее
 * успешное измерение: если трек правили после замера, честнее сказать «нет
 * данных», чем выдать приёмку старой версии. Поэтому измерение, у которого
 * есть результат, и есть ответ; ошибки инструмента — это не измерение.
 *
 * @param {Array<{tool?:string, facts?:object}>} observations
 * @returns {object|null}
 */
function acceptanceFromObservations(observations) {
  let found = null;
  for (const observation of observations ?? []) {
    if (observation?.tool !== 'audio_acceptance') continue;
    const acceptance = observation?.facts?.acceptance ?? null;
    if (acceptance) found = acceptance;
  }
  return found;
}

/**
 * Короткое резюме результата инструмента — то, что уходит в наблюдение.
 * @param {string} tool
 * @param {object} result
 * @returns {string}
 */
function summarize(tool, result) {
  if (!result) return '';
  if (tool === 'library_search') {
    const hits = result.hits ?? result.banks ?? [];
    if (!hits.length) return 'ничего не найдено';
    const first = hits[0];
    if (result.kind === 'samples') {
      return `${result.total ?? hits.length} совпадений; пример: ${hits.slice(0, 5).map((h) => `${h.name} (${h.bank}, лицензия: ${h.license})`).join('; ')}`;
    }
    if (result.kind === 'banks') {
      return hits.map((h) => `${h.bank} — ${h.names} имён, лицензия: ${h.license}`).join('; ');
    }
    return hits.slice(0, 6).map((h) => `${h.kind}:${h.id}`).join(', ');
  }
  if (tool === 'analyze_reference') {
    if (!result.ok) return result.reason ?? 'данных референса нет';
    const passport = result.reference?.passport;
    return `референс: ${passport?.durationS ?? 'нет данных'} с, BPM ${passport?.measurements?.tempo?.bpm ?? 'нет данных'}; Demucs-слои и кандидаты тембров измерены, ориентир не клон`;
  }
  if (tool === 'compose_spec') {
    return result.usedFallback
      ? `спека собрана из библиотеки (стиль ${result.style}), код ${String(result.code ?? '').length} символов`
      : `спека собрана моделью (стиль ${result.style}), код ${String(result.code ?? '').length} символов`;
  }
  if (tool === 'compile') {
    return `код ${String(result.code ?? '').length} символов, партий: ${(result.parts ?? []).join(', ') || '—'}`;
  }
  if (tool === 'edit_ir') {
    const delta = result.delta ?? {};
    return `трансформ ${result.transform}: оценка ${delta.scoreBefore} → ${delta.scoreAfter}, темп ${delta.bpmBefore} → ${delta.bpmAfter}`;
  }
  if (tool === 'style_constants') {
    if (!result.ok) return result.reason ?? 'констант нет';
    const c = result.constants ?? {};
    const bpm = Array.isArray(c.bpm_range) ? `${c.bpm_range[0]}–${c.bpm_range[1]}` : '—';
    return `константы стиля «${result.style}» ${result.cached ? 'из кэша' : 'записаны'}: `
      + `${c.genre ?? '—'}, BPM ${bpm}, ключ ${c.typical_key ?? '—'}, `
      + `уверенность ${c.confidence ?? '—'}, источников ${(c.sources ?? []).length}`;
  }
  if (tool === 'audio_acceptance') {
    if (!result.ok) return result.reason ?? 'приёмку измерить не удалось';
    const a = result.acceptance ?? {};
    const m = a.metrics ?? {};
    const lufs = Number.isFinite(m.lufsI) ? `${m.lufsI} LUFS-I` : 'нет данных';
    const peak = Number.isFinite(m.truePeakDbtp) ? `${m.truePeakDbtp} dBTP` : 'нет данных';
    const repeat = a.repeatability
      ? `Δ ${a.repeatability.lufsDeltaDb} LU (${a.repeatability.passed ? 'пройдена' : 'НЕ пройдена'})`
      : 'не измерена';
    return `приёмка ${a.passed ? 'пройдена' : 'НЕ пройдена'}: ${lufs}, true peak ${peak}, `
      + `клиппинг ${m.clipCount ?? '—'}, повторяемость ${repeat}; `
      + `ошибки: ${(a.errorCodes ?? []).join(', ') || 'нет'}; `
      + `предупреждения: ${(a.warningCodes ?? []).join(', ') || 'нет'}`;
  }
  if (tool === 'web_search') {
    if (!result.available) return `интернет недоступен: ${result.reason}`;
    const count = (result.results ?? []).length;
    const cost = Number(result.costDollars?.total ?? 0);
    const list = (result.results ?? []).map((r) => `${r.title} — ${r.url}`).join('; ') || 'ничего не найдено';
    return `${count} результатов${cost > 0 ? `, цена $${cost}` : ''}: ${list}`;
  }
  if (tool === 'web_fetch') {
    if (!result.text) return `не прочитано: ${result.reason ?? '—'}`;
    // Превью текста остаётся: по нему модель отвечает по содержанию страницы.
    return `прочитано ${String(result.text).length} симв. (${result.source ?? 'fetch'}): ${String(result.text).slice(0, 400)}`;
  }
  if (tool === 'freesound_search') {
    if (!result.available) return `поиск сэмплов недоступен: ${result.reason}`;
    const count = (result.results ?? []).length;
    const rejected = Number(result.filteredOut ?? 0);
    const list = (result.results ?? []).map((r) => `${r.name} (${r.licenseId}, ${r.duration ?? '?'} с)`).join('; ') || 'ничего не найдено';
    return `${count} сэмплов${rejected ? `, отклонено по лицензии: ${rejected}` : ''}: ${list}`;
  }
  if (tool === 'sample_passport') {
    const passport = result.passport ?? {};
    return `паспорт «${result.id ?? ''}»: ${Number(passport.durationS ?? 0)} с, центроид ${passport.spectral?.centroidHz ?? '—'} Гц, атак ${passport.transients?.count ?? '—'}, характер: ${(passport.character ?? []).join(', ') || '—'}`;
  }
  if (tool === 'pool_search') {
    return `${result.found ?? 0} совпадений в пуле: ${(result.results ?? []).map((item) => `${item.name} (${item.licenseId})`).join('; ') || 'ничего не найдено'}`;
  }
  if (tool === 'usage_report') {
    return `стоимость ${JSON.stringify(result.costUsd ?? result.night ?? null)}`;
  }
  return JSON.stringify(result).slice(0, 400);
}

/**
 * Ответ без LLM: собирается из наблюдений. Не выдумывает ничего — только
 * пересказывает то, что вернули инструменты.
 * @param {{plan:object, observations:Array, degraded:Array}} options
 * @returns {string}
 */
export function deterministicAnswer({ plan, observations, degraded }) {
  const lines = [`План: ${plan.goal}`, ''];
  if (!observations.length) {
    lines.push('Инструменты не вызывались: нечего показать по фактам.');
    return lines.join('\n');
  }
  for (const obs of observations) {
    lines.push(`• ${obs.tool}: ${obs.ok ? (obs.degraded ? 'деградация' : 'ок') : 'не сработал'}`);
    if (obs.reason) lines.push(`  причина: ${obs.reason}`);
    if (obs.summary) lines.push(`  ${obs.summary}`);
    if (obs.code) {
      lines.push('```');
      lines.push(obs.code);
      lines.push('```');
    }
  }
  if (degraded.length) {
    lines.push('', 'Честная оговорка: часть инструментов не дала данных — перечислено выше.');
  }
  lines.push('', '(Ответ собран без модели: LLM недоступен или не ответил.)');
  return lines.join('\n');
}

/**
 * Режим «композитор» обещает трек — значит, трек будет собран.
 *
 * Модель (и нативный путь, и текстовый план) может ограничиться поиском:
 * вызвать web_search, web_fetch и библиотеку, но не compose_spec. Тогда
 * агент отвечает словами на запрос «сделай бит» — режим не выполнил свою
 * задачу. Поэтому сборка и компиляция — гарантия режима, а не пожелание
 * модели: если спеки нет, собираем её, если кода нет — компилируем.
 *
 * @param {object} options
 * @returns {Promise<object[]>} события, которые нужно отдать клиенту
 */
async function ensureComposed({ mode, ctx, bag, observations, degradedTools, prompt, called }) {
  const events = [];
  if (mode.id !== 'composer') return events;
  // Спека, собранная в нативном цикле, живёт в bag; ctx — отдельный объект.
  // Без синхронизации compile видел «нет спеки» при уже собранной спеке.
  ctx.currentSpec = bag.spec ?? ctx.currentSpec;
  ctx.reference = bag.reference ?? ctx.reference;

  const run = async (tool, args, why) => {
    events.push({ type: 'tool_start', id: tool, why });
    const result = await runTool(tool, args, ctx);
    const ok = Boolean(result?.ok);
    const degraded = Boolean(result?.degraded);
    const summary = summarize(tool, result ?? {});
    observations.push({
      tool,
      ok,
      degraded,
      reason: result?.reason ?? null,
      summary,
      code: result?.code ?? null,
      chars: null,
    });
    if (degraded || !ok) degradedTools.push({ tool, reason: result?.reason ?? 'без причины' });
    if (ok && tool === 'compose_spec') {
      bag.spec = result.spec ?? null;
      bag.code = result.code ?? bag.code;
      ctx.currentSpec = bag.spec;
    }
    if (ok && tool === 'compile') bag.code = result.code ?? bag.code;
    events.push({
      type: 'tool_end',
      id: tool,
      ok,
      degraded,
      reason: result?.reason ?? null,
      summary,
      chars: null,
      ms: 0,
    });
  };

  if (!called.has('compose_spec') && !bag.spec) {
    await run('compose_spec', { prompt: String(prompt ?? '').slice(0, 400) }, 'режим «композитор» обещает трек');
  }
  if (!called.has('compile')) {
    await run('compile', {}, 'скомпилировать спеку в играющий код');
  }
  return events;
}

/**
 * Основной цикл агента.
 *
 * @param {{
 *   prompt: string,
 *   mode?: string|{id?:string},
 *   currentCode?: string|null,
 *   currentIr?: object|null,
 *   history?: Array<{role:string, content:string}>,
 *   signal?: AbortSignal,
 *   env?: object,
 *   fetchImpl?: Function,
 * }} options
 * @returns {AsyncGenerator<object>} события агента
 */
export async function* runAgent({
  prompt,
  mode: requestedMode,
  currentCode = null,
  currentIr = null,
  history = [],
  signal,
  env = process.env,
  fetchImpl,
} = {}) {
  // Режим принимается как id ('research') или как объект режима
  // ({ id: 'research' }). Молча уходить в «чат» при неверном типе нельзя:
  // запрос «исследуй стиль» без инструментов — это другой результат, и
  // потеря режима выглядит как поломка агента (D-172).
  const modeId = typeof requestedMode === 'string'
    ? requestedMode
    : (requestedMode && typeof requestedMode === 'object' ? requestedMode.id : null);
  const mode = modeById(modeId || detectMode(prompt));
  if (modeId && mode.id !== modeId) {
    // Явный запрос режима, которого нет: говорим об этом в лог, а не
    // делаем вид, что всё идёт как задумано.
    console.error(`[agent] неизвестный режим «${modeId}» — работаем в «${mode.id}»`);
  }
  // Сверка с кэшем стиля: стиль, который уже исследован, не исследуется
  // заново ни нативным, ни текстовым путём (§2, D-170).
  const cachedStyle = matchCachedStyle(prompt, { path: cacheFilePath(env) });
  // Попадание в кэш стиля — ОДИН раз, здесь, до развилки на пути.
  //
  // ЗАЧЕМ НЕ В ЦИКЛЕ. Раньше событие `cache_hit` эмитил только нативный
  // цикл. При откате на текстовый план (провайдер не умеет вызовы
  // инструментов) факт молча терялся: модель константы из кэша получала, а
  // панель — нет. Пользователь видел обычный ответ и не знал, что стиль
  // уже исследован (D-172).
  //
  // ПОЧЕМУ ЭТО НЕ «ПОКАЗАНО ПОЛЬЗОВАТЕЛЮ». Событие — локальный факт о кэше,
  // а не вывод модели. Счётчик «что уже показано» (см. ниже) решает, можно
  // ли откатиться на текстовый план, и попадание в кэш его не блокирует.
  if (cachedStyle) {
    yield {
      type: 'cache_hit',
      style: cachedStyle.style,
      updatedAt: cachedStyle.updatedAt ?? null,
      sources: cachedStyle.constants?.sources ?? [],
      summary: cachedStyleSummary(cachedStyle),
    };
  }
  const guard = new SessionGuard({
    maxSteps: mode.maxSteps,
    maxToolCalls: mode.maxToolCalls,
    maxWallMs: mode.maxWallMs,
  });

  const ctx = {
    env,
    fetchImpl,
    signal,
    currentCode,
    currentIr,
    // Спека текущей сессии. Её собирает compose_spec, и её же используют
    // compile и edit_part: модель придумывала собственную, невалидную.
    currentSpec: null,
    completeChat: (options) => completeChat({ ...options, feature: 'agent-plan' }),
    onUsage: null,
  };

  // --- Нативные вызовы инструментов ------------------------------------
  // Первый путь: модель сама вызывает инструменты (function-calling).
  // Аргументы приходят от провайдера уже объектами, модель видит результат
  // и решает дальше. Если провайдер вызовы не поддерживает — падаем на
  // запасной путь ниже (текстовый план), агент работает в обоих режимах.
  const nativeCaller = nativeToolCaller();
  const nativeAvailable = Boolean(nativeCaller) && mode.tools.length > 0;
  if (nativeAvailable) {
    const before = usageSummary();
    const cacheable = isCacheable({ hasHistory: history.length > 0, usesMeasurements: false });
    const key = cacheKey({ question: prompt, mode: mode.id, catalogVersion: catalogVersion() });
    const cached = cacheable ? answerCache.get(key) : null;
    if (cached && typeof cached === 'object') {
      // Кэшированный ответ — тот же текст, что видел пользователь, поэтому и
      // контракт с чек-листом считаем по нему: панель не должна показывать
      // «нет данных» там, где пункт был проверен.
      const cachedContract = validateAnswer(cached.answer ?? '', {
        mode: mode.id,
        sources: [],
        code: cached.code ?? null,
      });
      const cachedChecklist = runChecklist({
        text: cached.answer ?? '',
        code: cached.code ?? null,
        spec: cached.spec ?? null,
        errors: [],
        mode: mode.id,
        sources: [],
      });
      yield { type: 'text', text: cached.answer };
      yield { type: 'usage', tokens: 0, costUsd: 0, cached: true, estimated: false, priceKnown: false };
      yield {
        type: 'done',
        mode: mode.id,
        answer: cached.answer,
        answerSource: 'cache',
        planSource: 'model',
        toolsUsed: cached.toolsUsed ?? [],
        degraded: [],
        observations: [],
        contract: cachedContract,
        checklist: cachedChecklist,
        track: { code: cached.code ?? null, spec: cached.spec ?? null, ir: null },
        guard: guard.snapshot(),
      };
      return;
    }

    let nativeResult = null;
    let emitted = 0;
    let fellBack = false;
    try {
      for await (const event of runNativeAgent({
        prompt,
        mode,
        currentCode,
        currentIr,
        history,
        signal,
        env,
        fetchImpl,
        guard,
        completeChatTools: nativeCaller,
        completeChat: ctx.completeChat,
        onUsage: ctx.onUsage,
        // Событие о попадании в кэш стиля уже показано выше — одним событием
        // на весь запуск, независимо от пути.
        emitCacheHit: false,
      })) {
        if (event.type === 'native_result') {
          nativeResult = event;
          continue;
        }
        // Счётчик «что уже показано пользователю» решает, можно ли откатиться
        // на текстовый план. `cache_hit` — локальный факт о кэше стиля, он
        // не зависит от модели и приходит ДО первого обращения к ней.
        // Считать его «выданным» нельзя: иначе при провайдере без вызовов
        // инструментов агент падал бы вместо отката (D-172).
        // Событие о кэше показывается выше и сюда не доходит, но правило
        // остаётся: нативный цикл не должен ломать откат из-за служебного
        // события.
        if (event.type !== 'cache_hit') emitted += 1;
        yield event;
      }
    } catch (err) {
      // Провайдер не умеет вызовы — уходим на текстовый план. Или модель
      // упала на первом же обращении: тогда тоже текстовый план, он умеет
      // работать без модели вовсе (эвристика + локальные инструменты).
      const canFallBack = err?.code === 'TOOLS_UNSUPPORTED' || err?.fallbackToPlan === true;
      if (!canFallBack || emitted > 0) throw err;
      fellBack = true;
    }

    if (!fellBack && nativeResult) {
      const observations = nativeResult.observations ?? [];
      const degradedTools = nativeResult.degradedTools ?? [];
      const bag = nativeResult.bag ?? { spec: null, code: currentCode, ir: currentIr };
      // Режим «композитор» обещает трек: если модель ограничилась поиском,
      // сборка и компиляция выполняются всё равно.
      const composed = await ensureComposed({
        mode,
        ctx,
        bag,
        observations,
        degradedTools,
        prompt,
        called: new Set(observations.map((obs) => obs.tool)),
      });
      for (const event of composed) yield event;
      let answer = nativeResult.answer ?? '';
      let answerSource = nativeResult.answerSource ?? 'model';
      // Финализация: §5 (протокол отказов) + §7 (контракт ответа) + §8
      // (чек-лист). Текст модели сохраняется дословно, недостающее
      // дописывается отдельным блоком.
      const finalized = finalizeAnswer({
        answer,
        mode: mode.id,
        goal: String(prompt).slice(0, 200),
        observations,
        code: bag.code ?? null,
        spec: bag.spec ?? null,
        deniedTools: nativeResult.deniedTools ?? [],
        acceptance: acceptanceFromObservations(observations),
        answerSource: answer ? 'model' : 'observations',
      });
      answer = finalized.text;
      if (!answerSource || answerSource === 'observations') {
        answerSource = 'observations';
        yield { type: 'text', text: answer };
      } else if (finalized.addition) {
        yield { type: 'text', text: finalized.addition };
      }

      const after = usageSummary();
      const measuredTokens = after.totalTokens - before.totalTokens;
      const measuredCost = Number((after.costUsd - before.costUsd).toFixed(6));
      const estimate = measuredTokens > 0 ? null : estimateUsage(answer, prompt);
      const tokens = measuredTokens > 0 ? measuredTokens : estimate.promptTokens + estimate.completionTokens;

      // Ответ с измерением в кэш не кладём: числа приёмки устаревают, а
      // кэшированный ответ показывал бы их как свежие. Приёмка — измерение
      // ровно в том смысле, как «usesMeasurements» для остальных инструментов.
      const usesMeasurements = observations.some((obs) => ['compose_spec', 'edit_ir', 'analyze_reference', 'audio_acceptance'].includes(obs.tool));
      if (cacheable && !usesMeasurements && answer.trim()) {
        answerCache.set(key, {
          answer,
          code: bag.code ?? null,
          spec: bag.spec ?? null,
          toolsUsed: nativeResult.toolsUsed ?? [],
        });
      }

      yield {
        type: 'usage',
        tokens,
        costUsd: measuredCost,
        requestCount: after.requests - before.requests,
        estimated: !measuredTokens,
        priceKnown: measuredCost > 0,
      };
      yield {
        type: 'done',
        mode: mode.id,
        answer,
        answerSource,
        planSource: 'model',
        toolsUsed: nativeResult.toolsUsed ?? [],
        degraded: degradedTools,
        observations,
        // Контракт §7 и чек-лист §8 — в обоих путях одинаково: панель и
        // потребитель видят, что проверено, а что осталось «нет данных».
        contract: finalized.contract,
        checklist: finalized.checklist,
        track: {
          code: nativeResult.bag?.code ?? null,
          spec: nativeResult.bag?.spec ?? null,
          ir: nativeResult.bag?.ir ?? null,
        },
        guard: guard.snapshot(),
      };
      return;
    }
  }

  // --- План -------------------------------------------------------------
  let plan = null;
  let planSource = 'heuristic';
  try {
    const answer = await completeChat({
      messages: plannerMessages({
        mode: mode.id,
        prompt,
        tools: mode.tools,
        context: { code: currentCode, cachedStyle },
        history,
      }),
      temperature: 0.1,
      signal,
      feature: 'agent-plan',
      responseFormat: { type: 'json_object' },
    });
    plan = parsePlan(answer);
    if (plan) planSource = 'model';
  } catch (err) {
    if (signal?.aborted) {
      yield { type: 'error', message: 'Запрос отменён' };
      return;
    }
    // Ошибка модели — не ошибка режима: план строим эвристикой.
    // Причину пишем в лог: молча проглоченная ошибка планирования выглядит
    // как «модель ответила ерундой», а это разные вещи.
    console.error('[agent] план от модели не получен:', err?.message || err);
    plan = null;
  }
  if (!plan) {
    plan = heuristicPlan(prompt);
    planSource = 'heuristic';
  }
  // Инструменты вне режима в план не пускаем: режим — это и есть лимит.
  // Отброшенные инструменты запоминаем: пользователь должен услышать, что
  // режим не имеет этого инструмента (§5), а не молча получить меньше.
  const allowed = new Set(mode.tools);
  const deniedTools = [];
  const steps = (plan.steps ?? []).filter((step) => {
    if (allowed.has(step.tool)) return true;
    deniedTools.push(step.tool);
    return false;
  });
  plan = { ...plan, steps };

  yield {
    type: 'plan',
    mode: mode.id,
    modeLabel: mode.label,
    goal: plan.goal,
    steps: steps.map((step) => ({ tool: step.tool, args: step.args, why: step.why ?? null })),
    planSource,
    degraded: planSource === 'heuristic',
    reason: planSource === 'heuristic' ? 'Модель не дала валидный план — шаги выбраны по правилам.' : null,
  };

  // --- Выполнение шагов -------------------------------------------------
  const observations = [];
  const degradedTools = [];
  const bag = { spec: null, code: currentCode, ir: currentIr };
  let index = 0;

  // Шаги выполняются из очереди: после успешного поиска цикл может добавить
  // шаг «прочитать найденную страницу». Модель не знает адрес заранее, а
  // гейт A требует путь «найди → прочитай → собери»: без чтения запрос
  // остаётся сбором заголовков.
  const queue = [...steps];
  let queueIndex = 0;

  while (queueIndex < queue.length) {
    const step = queue[queueIndex];
    queueIndex += 1;
    if (signal?.aborted) {
      yield { type: 'error', message: 'Запрос отменён' };
      return;
    }
    if (!guard.canStep()) {
      yield { type: 'error', message: `Лимит шагов (${guard.limits.maxSteps}) исчерпан.` };
      break;
    }
    if (guard.isOutOfTime()) {
      yield { type: 'error', message: `Лимит времени (${Math.round(guard.limits.maxWallMs / 1000)} с) исчерпан.` };
      break;
    }
    const allowedCall = guard.canCallTool(step.tool);
    if (!allowedCall.allowed) {
      yield { type: 'tool_end', id: step.tool, ok: false, degraded: false, reason: allowedCall.reason, ms: 0 };
      observations.push({ tool: step.tool, ok: false, degraded: false, reason: allowedCall.reason });
      continue;
    }

    guard.countStep();
    guard.countToolCall(step.tool);
    index += 1;

    // Аргументы подставляются из контекста, если модель их не задала:
    // edit_ir берёт текущий план трека. Для compose_spec и compile спека
    // не аргумент, а состояние сессии (ctx.currentSpec): модель придумывала
    // собственную, невалидную — и та ломала компиляцию.
    const args = { ...(step.args ?? {}) };
    if (step.tool === 'edit_ir' && !isPlainObject(args.ir) && isPlainObject(bag.ir)) {
      args.ir = bag.ir;
    }

    yield { type: 'tool_start', id: step.tool, index, args, why: step.why ?? null };

    // Время инструмента меряем высокоточным таймером: Date.now() имеет
    // миллисекундную сетку и для быстрых инструментов честно показывал «0 мс»,
    // хотя работа была. Округляем до 0.1 мс — дробная часть значима.
    const startedAt = performance.now();
    const result = await runTool(step.tool, args, ctx);
    const ms = Math.round((performance.now() - startedAt) * 10) / 10;

    const ok = Boolean(result?.ok);
    const degraded = Boolean(result?.degraded);
    if (ok && step.tool === 'analyze_reference') {
      bag.reference = result.reference;
      ctx.reference = result.reference;
    }
    if (ok && step.tool === 'compose_spec') {
      bag.spec = result.spec ?? null;
      bag.code = result.code ?? bag.code;
      ctx.currentSpec = bag.spec;
    }
    if (ok && step.tool === 'compile') {
      bag.code = result.code ?? bag.code;
    }
    if (ok && step.tool === 'edit_ir') {
      bag.ir = result.ir ?? bag.ir;
    }

    const observation = {
      tool: step.tool,
      ok,
      degraded,
      reason: result?.reason ?? null,
      summary: summarize(step.tool, result ?? {}),
      code: step.tool === 'compose_spec' ? result?.code ?? null : step.tool === 'compile' ? result?.code ?? null : null,
      // Длина прочитанного текста: «страница прочитана» — измеримое
      // утверждение, а не «инструмент отработал».
      chars: typeof result?.text === 'string' ? result.text.length : null,
      // Структурные факты и источники: на них опираются протокол отказов
      // (§5) и контракт ответа (§7.6).
      facts: factsFromResult(step.tool, result ?? {}),
      sources: sourcesFromResult(step.tool, result ?? {}),
    };
    observations.push(observation);
    if (degraded || !ok) degradedTools.push({ tool: step.tool, reason: result?.reason ?? 'без причины' });

    // Поиск нашёл страницу — читаем её. Шаг добавляется в очередь на лету:
    // адрес известен только после поиска, а без текста страницы агент знает
    // лишь заголовок. Шаг видно в панели отдельной карточкой.
    if (ok && step.tool === 'web_search' && allowed.has('web_fetch')
      && !queue.some((item) => item.tool === 'web_fetch')) {
      // Берём результат с текстом страницы: он уже оплачен поиском, поэтому
      // вторую загрузку не делаем. Если текста нет — читаем страницу отдельно.
      const found = (result?.results ?? []).filter((item) => item?.url);
      const withText = found.find((item) => (item.textChars ?? String(item.text ?? '').length) >= 500);
      const url = (withText ?? found[0])?.url;
      if (url) {
        queue.push({
          tool: 'web_fetch',
          args: withText?.text ? { url, text: withText.text } : { url },
          why: 'прочитать найденную страницу (шаг добавлен после поиска)',
        });
      }
    }

    yield {
      type: 'tool_end',
      id: step.tool,
      index,
      ok,
      degraded,
      reason: result?.reason ?? null,
      summary: observation.summary,
      chars: observation.chars,
      ms,
    };
  }

  // --- Ответ ------------------------------------------------------------
  // Режим «композитор» обещает трек: если ни план, ни модель не дошли до
  // сборки, собираем и компилируем сейчас — иначе режим ответит словами.
  const composed = await ensureComposed({
    mode,
    ctx,
    bag,
    observations,
    degradedTools,
    prompt,
    called: new Set(observations.map((obs) => obs.tool)),
  });
  for (const event of composed) yield event;

  const usesMeasurements = observations.some((obs) => ['compose_spec', 'edit_ir', 'analyze_reference', 'audio_acceptance'].includes(obs.tool));
  const cacheable = isCacheable({ hasHistory: history.length > 0, usesMeasurements });
  const key = cacheKey({ question: prompt, mode: mode.id, catalogVersion: catalogVersion() });

  let answer = '';
  let answerSource = 'model';
  let answerMessagesText = '';
  if (cacheable) {
    const cached = answerCache.get(key);
    // Форма записи — объект (как у нативного пути): строка скрывала бы код
    // и спеку трека, а по ним чек-лист и панель понимают, что за ответ.
    if (cached && typeof cached === 'object' && typeof cached.answer === 'string') {
      answer = cached.answer;
      answerSource = 'cache';
    }
  }

  if (!answer) {
    const before = usageSummary();
    try {
      // Сообщения сохраняем: по ним же считаем оценку токенов, когда
      // провайдер не отдал счётчики. Оценка по голому запросу занижала бы
      // расход в разы: в промпте есть план и все наблюдения.
      const messages = answerMessages({ mode: mode.id, prompt, plan, observations, history, cachedStyle });
      answerMessagesText = JSON.stringify(messages);
      const stream = streamChat({
        messages,
        temperature: 0.4,
        signal,
        feature: 'agent-answer',
      });
      for await (const delta of stream) {
        if (signal?.aborted) {
          yield { type: 'error', message: 'Запрос отменён' };
          return;
        }
        answer += delta;
        yield { type: 'text', text: delta };
      }
    } catch (err) {
      if (signal?.aborted) {
        yield { type: 'error', message: 'Запрос отменён' };
        return;
      }
      // Модель недоступна — отвечаем по наблюдениям, а не падаем. Ответ
      // собирается по контракту §7, чтобы и без модели формат был один.
      answerSource = 'observations';
      answer = renderDeterministicAnswer({
        goal: plan?.goal ?? String(prompt).slice(0, 200),
        observations,
        notices: [],
      });
    }
    if (answerSource === 'model' && cacheable && answer.trim()) {
      // Форма записи — та же, что у нативного пути: кэш читает только
      // нативный путь, и строка вместо объекта была бы мёртвой записью.
      answerCache.set(key, {
        answer,
        code: bag.code ?? null,
        spec: bag.spec ?? null,
        toolsUsed: observations.map((obs) => obs.tool),
      });
    }
    const after = usageSummary();
    const measuredTokens = after.totalTokens - before.totalTokens;
    const measuredCost = Number((after.costUsd - before.costUsd).toFixed(6));
    // Счётчики провайдера могут не прийти (или это мок) — тогда токенов
    // «ноль», но это не «бесплатно», а «нет данных». Считаем оценку и
    // честно помечаем её, чтобы панель не показывала ноль как факт.
    const estimate = measuredTokens > 0 ? null : estimateUsage(answer, answerMessagesText || prompt);
    const tokens = measuredTokens > 0 ? measuredTokens : estimate.promptTokens + estimate.completionTokens;
    yield {
      type: 'usage',
      tokens,
      costUsd: measuredCost,
      requestCount: after.requests - before.requests,
      estimated: !measuredTokens,
      // Цена честно остаётся нулём, если модель неизвестна: выдумывать
      // стоимость нельзя, а «цена не измерена» — это честная формулировка.
      priceKnown: measuredCost > 0,
    };
  } else {
    yield { type: 'text', text: answer };
    yield { type: 'usage', tokens: 0, costUsd: 0, cached: true, estimated: false, priceKnown: false };
  }

  // Финализация ответа: §5 (протокол отказов) + §7 (контракт) + §8 (чек-лист).
  // Текст модели уже отдан потоком, поэтому недостающее уходит отдельным
  // блоком, а в «done» попадает полный ответ.
  const finalized = finalizeAnswer({
    answer,
    mode: mode.id,
    goal: plan?.goal ?? String(prompt).slice(0, 200),
    observations,
    code: bag.code ?? null,
    spec: bag.spec ?? null,
    deniedTools,
    acceptance: acceptanceFromObservations(observations),
    answerSource: answerSource === 'observations' ? 'observations' : 'model',
  });
  if (answerSource === 'observations') {
    yield { type: 'text', text: finalized.text };
  } else if (finalized.addition) {
    yield { type: 'text', text: finalized.addition };
  }

  yield {
    type: 'done',
    mode: mode.id,
    answer: finalized.text,
    answerSource,
    planSource,
    toolsUsed: observations.map((obs) => obs.tool),
    degraded: degradedTools,
    observations,
    contract: finalized.contract,
    checklist: finalized.checklist,
    track: { code: bag.code ?? null, spec: bag.spec ?? null, ir: bag.ir ?? null },
    guard: guard.snapshot(),
  };
}

/**
 * Оценка usage для провайдеров, которые не отдают счётчики токенов.
 * Используется, чтобы «цена агента» не была нулевой из-за молчаливого шлюза.
 * @param {string} text
 * @param {string} promptText
 * @param {{model?:string, provider?:string, feature?:string}} options
 */
export function recordEstimatedUsage(text, promptText, { model = 'unknown', provider = 'unknown', feature = 'agent' } = {}) {
  const estimate = estimateUsage(text, promptText);
  recordUsage({
    model,
    provider,
    feature,
    promptTokens: estimate.promptTokens,
    completionTokens: estimate.completionTokens,
    estimated: true,
  });
  return estimate;
}
