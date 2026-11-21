// Цикл итераций: подготовка опций, рендер и крутилка «предложить →
// применить → отрендерить → сравнить».
//
// Модуль не знает про публичный API пакета: он получает всё нужное
// аргументами и возвращает сырой результат цикла.

import { compileTrackSpec } from '../../music/compiler/index.js';
import { compareTwin } from '../compare.js';
import { decodeWav } from '../../../src/core/wav.js';

import { clone, round4 } from './helpers.js';
import { LAYER_ROLES } from './helpers.js';
import { applyOperations, LAYER_SCORE_FIELD, LAYERS } from './ops.js';
import { measureLayerBands } from './bands.js';
import { buildModelPayload, parseModelOperations, REFINE_SYSTEM_PROMPT } from './prompt.js';
import { BASE_CAVEATS as SHARED_CAVEATS } from '../caveats.js';

/** Значения по умолчанию. Пороги узкие: план не должен уезжать от измерений. */
export const DEFAULT_OPTIONS = {
  iterations: 3,
  plateauThreshold: 0.01,
  bpmTolerancePct: 3,
  gainMin: 0,
  gainMax: 2,
  lateToleranceMs: 15,
  maxOperations: 8,
  temperature: 0.2,
  // Оценка звука аудио-моделью (MOSS-Audio). По умолчанию выключена:
  // цикл без неё работает как раньше — только измерения.
  assess: null,
  assessMaxTokens: 256,
};

/**
 * Рендерер на базе браузерного воркера (server/deepdive/render/render-worker.mjs).
 * Микс рендерится целиком, слои — по одной партии за раз: движок не умеет
 * сольный рендер, поэтому слой собирается из отдельных рендеров партий.
 */
export function createWorkerRenderer(worker, { fromCycle = 0, toCycle = 16, sampleRate = 48000, cps } = {}) {
  const renderCode = async (code) => {
    const result = await worker.render({ code, fromCycle, toCycle, sampleRate, cps });
    if (!result?.ok) throw new Error('рендер не удался');
    const audio = decodeWav(result.wav);
    return { channels: audio.channels, sampleRate: audio.sampleRate };
  };
  return async function renderCandidate({ code, spec }) {
    const mix = await renderCode(code);
    const layers = { mix };
    for (const [layer, roles] of Object.entries(LAYER_ROLES)) {
      const present = roles.filter((role) => spec?.parts?.roles?.[role]);
      if (!present.length) continue;
      const layerSpec = {
        ...spec,
        parts: { roles: Object.fromEntries(present.map((role) => [role, spec.parts.roles[role]])) },
      };
      layers[layer] = await renderCode(compileTrackSpec(layerSpec));
    }
    return layers;
  };
}

export function normalizeOptions(input) {
  const raw = input?.options ?? {};
  const pick = (key, fallback) => {
    for (const source of [raw, input]) {
      if (source && source[key] !== undefined && source[key] !== null) return source[key];
    }
    return fallback;
  };
  const iterations = Number(pick('iterations', DEFAULT_OPTIONS.iterations));
  const plateau = Number(pick('plateauThreshold', DEFAULT_OPTIONS.plateauThreshold));
  const tolerance = Number(pick('bpmTolerancePct', DEFAULT_OPTIONS.bpmTolerancePct));
  const gainMin = Number(pick('gainMin', DEFAULT_OPTIONS.gainMin));
  const gainMax = Number(pick('gainMax', DEFAULT_OPTIONS.gainMax));
  const lateTolerance = Number(pick('lateToleranceMs', DEFAULT_OPTIONS.lateToleranceMs));
  const maxOperations = Number(pick('maxOperations', DEFAULT_OPTIONS.maxOperations));
  const options = {
    iterations: Number.isFinite(iterations) && iterations > 0 ? Math.min(16, Math.floor(iterations)) : DEFAULT_OPTIONS.iterations,
    plateauThreshold: Number.isFinite(plateau) && plateau >= 0 ? plateau : DEFAULT_OPTIONS.plateauThreshold,
    bpmTolerancePct: Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : DEFAULT_OPTIONS.bpmTolerancePct,
    gainMin: Number.isFinite(gainMin) ? gainMin : DEFAULT_OPTIONS.gainMin,
    gainMax: Number.isFinite(gainMax) ? gainMax : DEFAULT_OPTIONS.gainMax,
    lateToleranceMs: Number.isFinite(lateTolerance) && lateTolerance >= 0 ? lateTolerance : DEFAULT_OPTIONS.lateToleranceMs,
    maxOperations: Number.isFinite(maxOperations) && maxOperations > 0 ? Math.floor(maxOperations) : DEFAULT_OPTIONS.maxOperations,
    temperature: Number(pick('temperature', DEFAULT_OPTIONS.temperature)),
    respond: pick('respond', pick('llm', null)),
    render: pick('render', null),
    worker: pick('worker', null),
    onIteration: pick('onIteration', null),
    reference: pick('reference', null),
    referenceBassNotes: pick('referenceBassNotes', null),
    referenceSwing: pick('referenceSwing', null),
    candidateBassNotes: pick('candidateBassNotes', null),
    candidateSwing: pick('candidateSwing', null),
    compare: pick('compare', null),
    assess: pick('assess', null),
    baselineAudio: pick('baselineAudio', null),
    assessMaxTokens: Number.isFinite(Number(pick('assessMaxTokens', DEFAULT_OPTIONS.assessMaxTokens)))
      ? Number(pick('assessMaxTokens', DEFAULT_OPTIONS.assessMaxTokens))
      : DEFAULT_OPTIONS.assessMaxTokens,
  };
  return options;
}

export function normalizeMetrics(metrics) {
  const overall = Number(metrics?.overall);
  return {
    overall: Number.isFinite(overall) ? overall : 0,
    // Покрытие едет вместе с оценкой: без него «0.9» неизвестно из каких
    // слоёв оно сложилось (см. D-098).
    coverage: metrics?.coverage ?? null,
    layers: metrics?.layers && typeof metrics.layers === 'object' ? clone(metrics.layers) : {},
  };
}

/** Стандартный компаратор: существующий compareTwin. */
export function defaultCompare(reference, options) {
  return (candidate, { iteration, label, plan }) => compareTwin({
    reference,
    candidate,
    referenceBassNotes: options.referenceBassNotes ?? null,
    candidateBassNotes: options.candidateBassNotes
      ? options.candidateBassNotes(plan)
      : (candidate?.bassNotes ?? null),
    referenceSwing: options.referenceSwing ?? null,
    candidateSwing: options.candidateSwing
      ? options.candidateSwing(plan)
      : (candidate?.swing ?? null),
    iterationLabel: label,
    iteration,
  });
}

/** Стандартный ответ модели: LLM проекта. Сеть вызывается только здесь. */
export async function defaultRespond({ messages, temperature }) {
  const { completeChat } = await import('../../llm/client.js');
  return completeChat({
    messages,
    temperature,
    responseFormat: { type: 'json_object' },
    feature: 'deepdive-refine',
  });
}

export const BASE_CAVEATS = SHARED_CAVEATS;

/**
 * Полосы слоёв по измеренному аудио: основание для проверки срезов
 * (set_part_filter). Если аудио слоя нет — слоя в измерениях нет, и операция
 * будет отклонена с причиной, а не применена «на глаз».
 *
 * @param {object} stems {drums, bass, other} — каждый {channels, sampleRate}
 */
async function measureStemsBands(stems) {
  const out = {};
  for (const layer of LAYERS) {
    const audio = stems?.[layer];
    if (!audio) continue;
    // eslint-disable-next-line no-await-in-loop
    const bands = await measureLayerBands(audio);
    if (bands) out[layer] = bands;
  }
  return out;
}

/**
 * Оценка звука аудио-моделью (MOSS-Audio) — если она подключена.
 *
 * ЗАЧЕМ ОЦЕНКА НЕ ЛОМАЕТ ЦИКЛ. Оценка — дополнительный сигнал, а не
 * условие работы: если сервис молчит, цикл продолжает считать на
 * измерениях, а отсутствие оценки попадает в честность итерации
 * («нет данных»), а не в нули.
 */
async function runAssessment(options, audio, role) {
  if (typeof options.assess !== 'function') return null;
  if (!audio) return null;
  const hasChannels = Array.isArray(audio.channels) && audio.channels.length > 0;
  const hasPath = typeof audio.path === 'string' && audio.path.length > 0;
  if (!hasChannels && !hasPath) return null;
  try {
    const input = hasPath
      ? { path: audio.path }
      : { channels: audio.channels, sampleRate: audio.sampleRate };
    const result = await options.assess(input, { role, maxNewTokens: options.assessMaxTokens });
    return result ?? null;
  } catch {
    // Оценка не прошла — цикл работает дальше без неё.
    return null;
  }
}

export function failedEntry(iteration, reason, rejected = []) {
  return {
    iteration,
    label: `iteration-${iteration}`,
    status: 'failed',
    changes: [],
    metrics: null,
    delta: null,
    rejected: rejected.map((item) => ({ op: item.op, reason: item.reason })),
    error: reason,
    honesty: {
      claims: [],
      caveats: [reason, 'итерация ничего не изменила: план остался прежним', ...BASE_CAVEATS],
    },
  };
}

/**
 * Сам цикл: baseline (iteration 0) — единственная точка отсчёта, дальше
 * каждая итерация предлагает правки плана, применяет их, рендерит и
 * сравнивает результат с оригиналом.
 *
 * @returns {Promise<{iterations:Array, best:object, log:string[], stopReason:string}>}
 */
export async function runRefineIterations({
  input,
  options,
  basePlan,
  baseline,
  measurements,
  stems,
  ctx,
  respond,
  render,
  compare,
  reference = null,
}) {
  const iterations = [];
  const log = [];

  // Оценка оригинала считается один раз: она не меняется от итерации к
  // итерации, а каждый запрос к модели стоит денег и времени.
  const referenceAssessment = await runAssessment(options, reference?.mix, 'reference');
  if (referenceAssessment && referenceAssessment.available === false) {
    log.push(`оценка звука оригинала недоступна: ${referenceAssessment.reason || 'нет данных'}`);
  }

  // Текущий кандидат: сначала — базовая версия (её отдал вызывающий), дальше
  // — результат последнего рендера. Оценка кандидата переиспользуется:
  // считаем её один раз на версию, а не дважды на итерацию.
  let currentCandidateAudio = options.baselineAudio ?? null;
  let currentAssessment = await runAssessment(options, currentCandidateAudio, 'candidate');
  // Аудио и оценка лучшей версии — рядом с best, но вне его (см. ниже).
  let bestAudio = options.baselineAudio ?? null;
  let bestAssessment = currentAssessment;

  let currentPlan = clone(basePlan);
  let currentCode = typeof input.code === 'string' && input.code.trim()
    ? input.code
    : compileTrackSpec(currentPlan);
  let currentMetrics = baseline;

  // Полосы слоёв кандидата: без них срез (set_part_filter) нечем подтвердить
  // и операция будет отклонена. Базовый кандидат рендерим один раз тем же
  // детерминированным движком, что и остальной цикл (D-104).
  ctx.layerBands = {};
  try {
    const baselineRender = await render({ code: currentCode, spec: currentPlan, iteration: 0 });
    ctx.layerBands = await measureStemsBands(baselineRender);
  } catch {
    // Рендер базы не удался — срезам в этой сессии не будет, а не будет
    // среза «на глаз».
    ctx.layerBands = {};
  }
  // Полосы оригинала: для отчёта (сравнение баланса «оригинал против
  // кандидата») и для контекста модели.
  ctx.referenceBands = await measureStemsBands(reference);

  let best = {
    iteration: 0,
    label: 'baseline',
    overall: baseline.overall,
    plan: clone(basePlan),
    code: currentCode,
    metrics: baseline,
  };

  iterations.push({
    iteration: 0,
    label: 'baseline',
    status: 'ok',
    changes: [],
    metrics: baseline,
    delta: { overall: 0 },
    rejected: [],
    honesty: {
      claims: [`базовая общая оценка ${baseline.overall} — из compareTwin`],
      caveats: [...BASE_CAVEATS],
    },
  });
  log.push(`baseline: общая оценка ${baseline.overall}`);

  let stopReason = null;
  let stopReasonCode = null;
  let stopReasonDetail = null;

  // Прогресс цикла: маршрут отдаёт его пользователю через SSE.
  // Ошибка в обработчике не должна ломать цикл.
  const notify = (entry) => {
    iterations.push(entry);
    if (typeof options.onIteration === 'function') {
      try {
        options.onIteration(entry, { log: [...log] });
      } catch {
        // обработчик прогресса не влияет на результат
      }
    }
  };

  for (let iteration = 1; iteration <= options.iterations; iteration += 1) {
    // Оценка текущего кандидата уже посчитана (currentAssessment): модель
    // должна видеть «что сейчас звучит» вместе с метриками, иначе правка
    // вслепую.
    const payload = buildModelPayload({
      iteration,
      baseline,
      current: currentMetrics,
      measurements,
      stems,
      plan: currentPlan,
      ctx,
      moss: {
        reference: referenceAssessment,
        candidate: currentAssessment,
      },
    });
    const messages = [
      { role: 'system', content: REFINE_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(payload, null, 2) },
    ];

    let raw;
    try {
      raw = await respond({ messages, payload, iteration, temperature: options.temperature });
    } catch (err) {
      const reason = `ошибка запроса к модели: ${err?.message ?? err}`;
      notify(failedEntry(iteration, reason));
      log.push(`итерация ${iteration}: ${reason}`);
      continue;
    }

    let operations;
    try {
      operations = parseModelOperations(raw);
    } catch (err) {
      const reason = `невалидный ответ модели: ${err?.message ?? err}`;
      notify(failedEntry(iteration, reason));
      log.push(`итерация ${iteration}: ${reason}`);
      continue;
    }
    if (operations.length > options.maxOperations) {
      const dropped = operations.length - options.maxOperations;
      operations = operations.slice(0, options.maxOperations);
      log.push(`итерация ${iteration}: лишних операций отброшено — ${dropped} (максимум ${options.maxOperations})`);
    }

    const { plan: nextPlan, applied, rejected } = applyOperations(currentPlan, operations, ctx);
    for (const item of rejected) {
      log.push(`итерация ${iteration}: отклонено ${JSON.stringify(item.op)} — ${item.reason}`);
    }
    if (!applied.length) {
      const reason = rejected.length
        ? 'ни одна операция не подтверждена измерениями'
        : 'модель не предложила операций';
      notify(failedEntry(iteration, reason, rejected));
      log.push(`итерация ${iteration}: ${reason}`);
      continue;
    }

    let nextCode;
    try {
      nextCode = compileTrackSpec(nextPlan);
    } catch (err) {
      const reason = `план не принят компилятором: ${err?.message ?? err}`;
      notify(failedEntry(iteration, reason, rejected));
      log.push(`итерация ${iteration}: ${reason}`);
      continue;
    }

    let candidate;
    try {
      candidate = await render({ code: nextCode, spec: nextPlan, iteration });
    } catch (err) {
      const reason = `рендер не удался: ${err?.message ?? err}`;
      notify(failedEntry(iteration, reason, rejected));
      log.push(`итерация ${iteration}: ${reason}`);
      continue;
    }

    let nextMetrics;
    try {
      const rawMetrics = await compare(candidate, {
        iteration,
        label: `iteration-${iteration}`,
        plan: nextPlan,
      });
      nextMetrics = normalizeMetrics(rawMetrics);
    } catch (err) {
      const reason = `сравнение не удалось: ${err?.message ?? err}`;
      notify(failedEntry(iteration, reason, rejected));
      log.push(`итерация ${iteration}: ${reason}`);
      continue;
    }

    // Полосы нового кандидата: следующая итерация будет предлагать срезы
    // уже по свежему измерению.
    ctx.layerBands = await measureStemsBands(candidate);

    // Оценка нового кандидата: она пойдёт в payload СЛЕДУЮЩЕЙ итерации
    // (там модель увидит, что изменилось со звуком) и в отчёт этой.
    const nextAssessment = await runAssessment(options, candidate?.mix, 'candidate');
    if (nextAssessment?.available === false) {
      log.push(`итерация ${iteration}: оценка звука кандидата недоступна — ${nextAssessment.reason || 'нет данных'}`);
    }

    const improvement = nextMetrics.overall - baseline.overall;
    const delta = { overall: round4(improvement) };
    const layerDelta = {};
    for (const [name, field] of Object.entries(LAYER_SCORE_FIELD)) {
      const before = Number(baseline.layers?.[name]?.[field]);
      const after = Number(nextMetrics.layers?.[name]?.[field]);
      if (Number.isFinite(before) && Number.isFinite(after)) {
        layerDelta[name] = round4(after - before);
      }
    }
    if (Object.keys(layerDelta).length) delta.layers = layerDelta;

    const caveats = [...BASE_CAVEATS];
    if (rejected.length) {
      caveats.push(`отклонено операций: ${rejected.length} — значения не подтверждены измерениями`);
    }
    // Отсутствие оценки — это «нет данных», а не «всё хорошо»: без неё
    // модель слышала только цифры.
    if (typeof options.assess === 'function' && nextAssessment?.available !== true) {
      caveats.push('оценка звука моделью MOSS недоступна — правки опираются только на измерения');
    }
    notify({
      iteration,
      label: `iteration-${iteration}`,
      status: 'ok',
      changes: applied.map((item) => item.description),
      metrics: nextMetrics,
      delta,
      plan: clone(nextPlan),
      assessment: nextAssessment
        ? {
            available: Boolean(nextAssessment.available),
            text: nextAssessment.text ?? '',
            estimates: nextAssessment.estimates ?? {},
          }
        : null,
      rejected: rejected.map((item) => ({ op: item.op, reason: item.reason })),
      honesty: {
        claims: applied.map((item) => item.description),
        caveats,
      },
    });
    for (const item of applied) log.push(`итерация ${iteration}: ${item.description}`);
    log.push(
      `итерация ${iteration}: общая оценка ${baseline.overall} → ${nextMetrics.overall} (дельта ${delta.overall})`,
    );

    const previousBest = best;
    // Аудио и оценка «лучшей» версии хранятся рядом с best, но НЕ внутри
    // него: best возвращается наружу и уходит в JSON-отчёт, а каналы
    // звука туда попадать не должны.
    const previousBestAudio = bestAudio;
    const previousBestAssessment = bestAssessment;
    // «Лучший» — последняя версия, которая не хуже лучшей: при равной оценке
    // предпочитаем более поздний план (он может отличаться деталями).
    if (nextMetrics.overall >= best.overall) {
      best = {
        iteration,
        label: `iteration-${iteration}`,
        overall: nextMetrics.overall,
        plan: clone(nextPlan),
        code: nextCode,
        metrics: nextMetrics,
      };
      bestAudio = candidate?.mix ?? null;
      bestAssessment = nextAssessment ?? null;
    }
    if (nextMetrics.overall < previousBest.overall) {
      // Ухудшение: возвращаемся к лучшему плану, чтобы цикл не деградировал.
      currentPlan = clone(previousBest.plan);
      currentCode = previousBest.code;
      currentMetrics = previousBest.metrics;
      currentCandidateAudio = previousBestAudio ?? currentCandidateAudio;
      currentAssessment = previousBestAssessment ?? currentAssessment;
      log.push(`итерация ${iteration}: оценка хуже лучшей — план возвращён к итерации ${previousBest.iteration}`);
    } else {
      currentPlan = nextPlan;
      currentCode = nextCode;
      currentMetrics = nextMetrics;
      currentCandidateAudio = candidate?.mix ?? currentCandidateAudio;
      currentAssessment = nextAssessment ?? currentAssessment;
    }

    if (improvement < options.plateauThreshold) {
      stopReason = 'плато';
      stopReasonCode = 'plateau';
      stopReasonDetail = improvement < 0
        ? `общая оценка упала на ${round4(Math.abs(improvement))} относительно baseline (порог улучшения ${options.plateauThreshold})`
        : `улучшение ${round4(improvement)} меньше порога ${options.plateauThreshold}`;
      log.push(`стоп: плато (plateau) — ${stopReasonDetail}`);
      break;
    }
  }

  if (!stopReason) {
    stopReason = 'бюджет итераций';
    stopReasonCode = 'budget';
    stopReasonDetail = `итераций: ${options.iterations}`;
    log.push(`стоп: бюджет итераций исчерпан (${options.iterations})`);
  }

  return {
    iterations,
    best,
    log,
    stopReason,
    stopReasonCode,
    stopReasonDetail,
    baseline: iterations[0],
  };
}
