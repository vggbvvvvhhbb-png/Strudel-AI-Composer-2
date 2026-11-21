// Полосы слоя: измерение спектра кандидата и проверка «осмысленности» среза.
//
// ЗАЧЕМ ЭТОТ МОДУЛЬ. Операция `set_part_filter` (срез по НЧ или ВЧ) —
// первая правка плана, значение которой не берётся из измерений темпа или
// нот, а значит, требует отдельного обоснования. Обоснование здесь одно и
// измеримое: «в слое действительно есть энергия в отсекаемой полосе, и эта
// полоса не самая тихая». Если энергии нет — фильтр ничего не меняет, и
// операция отклоняется.
//
// ЧЕСТНОСТЬ ПОРОГОВ. Доля энергии и допуск «не тише остальных полос» взяты
// НЕ «на глаз», а измерены на корпусе успешных треков проекта
// (scripts/calibrate-cut-thresholds.mjs, E-060): числа живут в
// `quality-policy.yaml` (раздел `refine_filters`) и читаются оттуда. Раньше
// здесь стояли эвристические 0.12 и 6 дБ без происхождения.
//
// FAIL-CLOSED. Если в политике нет ключа — это исключение, а не значение по
// умолчанию: молчаливый откат к «старым» числам означал бы, что замер
// перестал действовать, и никто бы об этом не узнал.

import { BANDS, measureBands } from '../../../src/audio/dsp/bands.js';
import { loadPolicy, policyValue } from '../../prompts/policy.js';
import { readWav } from '../pipeline/helpers.js';

const policy = loadPolicy();

/** Частоты среза: только края измеренной сетки полос (src/audio/dsp/bands.js). */
export const FILTER_CUTOFFS = {
  hpf: policyValue('refine_filters.cutoffs_hpf', policy),
  lpf: policyValue('refine_filters.cutoffs_lpf', policy),
};

/** Порог: доля энергии слоя в отсекаемой полосе. Измерено (E-060). */
export const MIN_CUT_ENERGY_SHARE = Number(
  policyValue('refine_filters.min_cut_energy_share', policy),
);

/** Порог: насколько отсекаемая полоса может быть тише остальных. Измерено (E-060). */
export const MAX_CUT_BAND_GAP_DB = Number(
  policyValue('refine_filters.max_cut_band_gap_db', policy),
);

/**
 * Измерение полос слоя из аудио.
 *
 * @param {object|null} audio {channels, sampleRate} либо {path}
 * @returns {Promise<Record<string, number>|null>} уровни полос в дБ или null
 */
export async function measureLayerBands(audio) {
  if (!audio) return null;
  try {
    if (Array.isArray(audio.channels) && audio.channels.length && Number(audio.sampleRate)) {
      return measureBands(audio.channels, Number(audio.sampleRate));
    }
    if (typeof audio.path === 'string' && audio.path) {
      const wav = await readWav(audio.path);
      if (!wav?.channels?.length) return null;
      return measureBands(wav.channels, wav.sampleRate);
    }
  } catch {
    // Аудио не прочиталось — это «нет данных», а не ноль.
    return null;
  }
  return null;
}

/** Полосы, которые затрагивает срез. */
export function affectedBands(filter, cutoff) {
  if (filter === 'hpf') return BANDS.filter((band) => band.high <= cutoff).map((band) => band.id);
  if (filter === 'lpf') return BANDS.filter((band) => band.low >= cutoff).map((band) => band.id);
  return [];
}

/** Энергия полосы из её уровня в дБ (0 для тишины). */
function bandEnergy(levelDb) {
  if (!Number.isFinite(levelDb)) return 0;
  return 10 ** (levelDb / 10);
}

/**
 * Доля энергии слоя в отсекаемой полосе и уровень самой громкой полосы
 * внутри и вне неё.
 *
 * @param {Record<string, number>} bands уровни полос в дБ
 * @param {string} filter 'hpf'|'lpf'
 * @param {number} cutoff частота среза
 */
export function cutShare(bands, filter, cutoff) {
  const ids = affectedBands(filter, cutoff);
  const inside = ids.map((id) => bandEnergy(bands?.[id]));
  const outside = BANDS.map((band) => band.id)
    .filter((id) => !ids.includes(id))
    .map((id) => bandEnergy(bands?.[id]));
  const total = [...inside, ...outside].reduce((sum, value) => sum + value, 0);
  const insideSum = inside.reduce((sum, value) => sum + value, 0);
  const level = (values) => {
    const max = Math.max(...values.map((value) => 10 * Math.log10(value || 1e-12)));
    return Number.isFinite(max) ? max : -Infinity;
  };
  return {
    bands: ids,
    share: total > 0 ? insideSum / total : 0,
    inside_max_db: level(inside),
    outside_max_db: level(outside),
  };
}

/**
 * Проверка: осмысленен ли срез в этом слое.
 *
 * @param {Record<string, number>} bands уровни полос в дБ
 * @param {string} filter 'hpf'|'lpf'
 * @param {number} cutoff частота среза
 * @returns {{ok:boolean, reason?:string, share?:number, bands?:string[]}}
 */
export function validateCut(bands, filter, cutoff) {
  const info = cutShare(bands, filter, cutoff);
  if (!info.bands.length) {
    return { ok: false, reason: `срез ${filter} ${cutoff} Гц не затрагивает ни одной измеренной полосы` };
  }
  if (info.share < MIN_CUT_ENERGY_SHARE) {
    return {
      ok: false,
      reason: `в отсекаемой полосе только ${Math.round(info.share * 100)} % энергии слоя (порог ${Math.round(MIN_CUT_ENERGY_SHARE * 100)} %) — фильтр ничего не меняет`,
      share: info.share,
      bands: info.bands,
    };
  }
  if (info.inside_max_db < info.outside_max_db - MAX_CUT_BAND_GAP_DB) {
    return {
      ok: false,
      reason: `отсекаемая полоса тише остальных на ${(info.outside_max_db - info.inside_max_db).toFixed(1)} дБ (допуск ${MAX_CUT_BAND_GAP_DB} дБ) — резать нечего`,
      share: info.share,
      bands: info.bands,
    };
  }
  return { ok: true, share: info.share, bands: info.bands };
}
