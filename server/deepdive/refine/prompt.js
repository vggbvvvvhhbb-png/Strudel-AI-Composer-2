// Что видит модель: системный промпт, разбор её ответа и сборка payload.
//
// Модель получает ТОЛЬКО JSON измерений и JSON метрик. Никаких аудиофайлов,
// никаких стектрейсов, никаких путей к файлам (см. sanitize).

import { groupsOf, round4 } from './helpers.js';
import { LAYERS, OP_RULES } from './ops.js';
import { MAX_CUT_BAND_GAP_DB, MIN_CUT_ENERGY_SHARE } from './bands.js';
import { sanitize } from './sanitize.js';
import { deriveMixHints, hintsForPayload } from '../moss/hints.js';

/** Системный промпт цикла самоулучшения. */
export const REFINE_SYSTEM_PROMPT = `Ты — редактор ПЛАНА музыкального трека для Strudel (https://strudel.cc).

Тебе дают три вещи:
1. JSON измерений оригинала (темп, лад, громкость, сетка ударов, ноты баса, аккорды);
2. JSON метрик сравнения код-двойника с оригиналом (общая оценка и оценки по слоям);
3. краткую сводку плана (TrackSpec) и список допустимых значений.

Твоя задача — предложить ТИПИЗИРОВАННЫЕ ПРАВКИ ПЛАНА, чтобы двойник лучше совпадал с оригиналом.

ЕСЛИ В ЗАПРОСЕ ЕСТЬ БЛОК moss — это качественная оценка звука аудио-моделью
(что она услышала в оригинале и в текущем кандидате). Это подсказка, а не
измерение: числа из блока moss НЕ подтверждают операции и не должны
переноситься в allowed_values. Ориентируйся на него, когда решаешь, ЧТО
именно стоит поправить (тембр, баланс, мутность, настроение), и опирайся
на измерения, когда выбираешь ЗНАЧЕНИЕ операции.

БЛОК moss В ПРОДАКШНЕ НЕ ПРИХОДИТ (D-178): точность вердиктов MOSS-Audio
измерена как 40 % строгих (2/5) при нулевой новизне — оценка отключена от
цикла. Блок остаётся только для A/B-замера (scripts/moss-ab-refine.mjs),
где модель сравнивается с оценкой. Если блока нет — работай только по
измерениям.

Темп и тональность в оценке модели ОТСУТСТВУЮТ намеренно: она их не
измеряет, а угадывает (замер E-056: средняя ошибка 22 BPM при согласии
повторов 1.0). Поэтому темп и лад берутся ТОЛЬКО из measurements, а
оценка модели может говорить лишь о качестве звука.

Правила ответа:
- Отвечай ТОЛЬКО одним JSON-объектом вида {"operations": [ {...} ]}. Без пояснений, без markdown-обёрток, без текста вокруг.
- Каждая операция — объект {"op": "<имя операции>", ...поля}. Список операций и их поля — в блоке allowed_operations.
- НИКАКОГО Strudel-кода: код собирается из плана компилятором, а не тобой.
- НИКАКОГО свободного текста: план принимает только операции из белого списка.
- Не выдумывай числа. Значение операции должно подтверждаться тем, что есть в измерениях: темп — только из measurements.tempo, ноты — только из измеренных нот, шаги — только из измеренной сетки, громкость — в диапазоне 0..2. Операции вне этого будут отклонены и ничего не изменят.
- Правь только то, что видно по метрикам, и не ломай то, что уже хорошо.
- Если по метрикам нечего менять — верни {"operations": []}.

Примеры формата операций:
{"op": "set_bpm", "value": 92}
{"op": "set_layer_gain", "layer": "drums", "value": 0.7}
{"op": "set_group_gain", "layer": "drums", "role": "kick", "group": 0, "value": 0.85}
{"op": "set_group_late", "layer": "drums", "role": "snare", "group": 0, "value": 8}
{"op": "set_layer_enabled", "layer": "bass", "value": false}
{"op": "set_group_steps", "layer": "drums", "role": "hats", "group": 0, "steps": [0, 4, 8, 12]}
{"op": "set_note_pattern", "layer": "bass", "value": "c2 ~ c2 ~"}
{"op": "set_part_filter", "role": "bass", "filter": "hpf", "value": 60}

Про set_part_filter: это единственная операция, где значение берётся не из
измерения темпа или нот, а из ИЗМЕРЕННОГО СПЕКТРА слоя. Частота среза должна
быть краем измеренной сетки полос (hpf: 60/150/400, lpf: 400/1500/4000), и
срез применится, только если в слое действительно есть энергия в
отсекаемой полосе: не меньше ${Math.round(MIN_CUT_ENERGY_SHARE * 100)} % энергии слоя
и полоса не тише остальных более чем на ${MAX_CUT_BAND_GAP_DB} дБ. Если такой энергии нет —
операция будет отклонена, поэтому не предлагай срез «на глаз».`;

/**
 * Разбор ответа модели в список операций.
 * @throws {Error} если ответ не JSON или в нём нет списка операций
 */
export function parseModelOperations(raw) {
  let text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) text = fenced[1];
  text = String(text).trim();
  if (!text) throw new Error('пустой ответ модели');
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`невалидный JSON: ${err?.message ?? err}`);
  }
  let operations = null;
  if (Array.isArray(data)) {
    operations = data;
  } else if (data && typeof data === 'object') {
    operations = data.operations ?? data.ops ?? data.changes ?? null;
    if (operations === null && typeof data.op === 'string') operations = [data];
  }
  if (!Array.isArray(operations)) {
    throw new Error('в ответе нет списка операций (ожидался ключ operations)');
  }
  return operations;
}

// ---------------------------------------------------------------------------
// Что видит модель
// ---------------------------------------------------------------------------

function planSummary(plan) {
  const roles = {};
  for (const [role, part] of Object.entries(plan?.parts?.roles ?? {})) {
    roles[role] = {
      activeIn: part.activeIn,
      pattern: part.pattern,
      groups: groupsOf(part).map(({ group, index }) => ({
        index,
        sample: group.sample,
        steps: group.steps,
        gain: group.gain,
        lateMs: group.lateMs ?? 0,
      })),
    };
  }
  return {
    bpm: plan?.meta?.bpm,
    key: plan?.meta?.key,
    style: plan?.meta?.style,
    sections: (plan?.structure?.sections ?? []).map((section) => ({
      name: section.name,
      cycles: section.cycles,
      energy: section.energy,
    })),
    roles,
  };
}

/** Описание белого списка операций для промпта. */
function describeOperations() {
  return Object.entries(OP_RULES).map(([op, rule]) => ({
    op,
    fields: rule.fields,
    rule: rule.rule,
  }));
}

/**
 * Вид оценки MOSS для payload: только текст и оценки модели.
 *
 * ЗАЧЕМ ТАК СКРОМНО. Ответ аудио-модели — свободный текст; в payload он
 * попадает целиком, но обрезан по длине: иначе одна длинная оценка вытеснит
 * из запроса измерения, ради которых цикл и существует. Пометка `measured:
 * false` и текст `note` напоминают модели (и человеку в отчёте), что это
 * оценка, а не замер.
 */
function mossView(assessment) {
  if (!assessment || assessment.available === false) {
    return {
      available: false,
      reason: assessment?.reason || 'нет данных',
      measured: false,
      text: '',
      estimates: {},
      semantic: null,
    };
  }
  const text = String(assessment.text ?? '');
  return {
    available: true,
    measured: false,
    text: text.length > 1200 ? `${text.slice(0, 1200)}…` : text,
    // Числа оценки (темп, тональность) вырезаны на уровне оценки (D-176):
    // модель их не измеряет, а угадывает.
    estimates: assessment.estimates ?? {},
    semantic: assessment.semantic ?? null,
    note: 'оценка аудио-модели, а не измерение',
  };
}

/**
 * Полезная нагрузка для модели: только JSON измерений и метрик плюс
 * разрешённые значения. Никакого аудио, никаких путей.
 */
export function buildModelPayload({ iteration, baseline, current, measurements, stems, plan, ctx, moss }) {
  const tolerance = ctx.options.bpmTolerancePct / 100;
  const measured = ctx.measuredBpm;
  const bpmRange = measured === null
    ? null
    : { measured, min: round4(measured * (1 - tolerance)), max: round4(measured * (1 + tolerance)) };
  const stemView = {
    drums: {
      grid_step: stems?.drums?.onsets?.grid?.step ?? null,
      swing: stems?.drums?.onsets?.swing ?? null,
      hit_count: Number(stems?.drums?.onsets?.count ?? (stems?.drums?.onsets?.hits ?? []).length) || null,
      measured_steps_by_role: ctx.measuredStepsByRole,
    },
    bass: {
      measured_note_names: [...ctx.measuredBassNotes].sort(),
    },
    other: {
      chords: sanitize(stems?.other?.chords ?? []),
    },
  };
  const payload = {
    iteration,
    task: 'предложить типизированные правки плана, чтобы код-двойник лучше совпадал с оригиналом',
    measurements: { ...sanitize(measurements ?? {}), stems: stemView },
    metrics: {
      baseline: { overall: baseline.overall, layers: baseline.layers },
      current: { overall: current.overall, layers: current.layers },
      improvement_vs_baseline: round4(current.overall - baseline.overall),
    },
    plan: planSummary(plan),
    allowed_values: {
      bpm: bpmRange,
      gain: { min: ctx.options.gainMin, max: ctx.options.gainMax },
      layers: LAYERS,
      roles: Object.keys(plan?.parts?.roles ?? {}),
      late_ms: { tolerance: ctx.options.lateToleranceMs },
    },
    allowed_operations: describeOperations(),
    rules: [
      'отвечай только JSON: {"operations": [...]}',
      'каждое значение должно подтверждаться измерениями',
      'операции вне белого списка будут отклонены',
      'не возвращай код и не возвращай текст',
    ],
  };
  // Блок оценок добавляется только когда оценка реально есть: пустой блок
  // «нет данных» в каждом запросе только шумит.
  if (moss && (moss.reference?.available || moss.candidate?.available)) {
    const hints = hintsForPayload([
      ...deriveMixHints(moss.reference, { plan }),
      ...deriveMixHints(moss.candidate, { plan }),
    ]);
    payload.moss = {
      reference: mossView(moss.reference),
      candidate: mossView(moss.candidate),
    };
    // Подсказки: слова модели, переведённые в кандидата на правку. Это
    // подсказка, а не измерение: значение операции всё равно проверяется по
    // измеренному спектру слоя.
    if (hints.length) payload.moss.hints = hints;
  }
  return payload;
}
