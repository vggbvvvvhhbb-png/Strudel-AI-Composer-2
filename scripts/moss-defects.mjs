// Дефекты микса известной величины — входы для стенда точности MOSS.
//
// ЗАЧЕМ ЭТОТ ФАЙЛ. Мы знаем, что MOSS-Audio отвечает текстом, но не знаем,
// насколько этот текст правдив. Чтобы это узнать, нужны треки, у которых
// ДЕФЕКТ ИЗВЕСТЕН ЗАРАНЕЕ: мы сами добавляем «бух» на +6 дБ и смотрим,
// назовёт ли его модель.
//
// ПРАВИЛО ФАЙЛА.
//   1. Каждый дефект описан числом (частота, дБ, Q) — не словом.
//   2. Каждый дефект ИЗМЕРЯЕТСЯ после применения: measureBands даёт дельту
//      по полосам. Дефект, который не измерился, — брак тест-кейса, а не
//      «примерно».
//   3. Ожидание модели описано ДВУМЯ наборами: строгим (точная формулировка
//      проблемы) и широким (жалоба на ту же область микса). Строгий —
//      основная метрика, широкий — рядом, чтобы видеть разницу «не назвал
//      проблему» и «назвал не ту формулировку».
//
// ГРАНИЦА. Это НЕ генератор плохой музыки: дефекты синтетические и
// однозначные. Задача файла — измерить точность вердикта модели, а не
// смоделировать всё, что бывает с миксом.

import { Biquad } from '../src/audio/dsp/biquad.js';
import { measureBands } from '../src/audio/dsp/bands.js';

/** Пропускает каналы через фильтр (каждый канал — свой экземпляр). */
function filterChannels(channels, sampleRate, makeFilter) {
  return channels.map((channel) => {
    const filter = makeFilter();
    const out = new Float64Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) out[i] = filter.processSample(channel[i]);
    return out;
  });
}

/** Полка: lowshelf/highshelf с заданной частотой и усилением в дБ. */
function shelf(channels, sampleRate, type, freq, gainDb) {
  return filterChannels(channels, sampleRate, () => new Biquad(type, { freq, sr: sampleRate, gainDb }));
}

/** Пиковый фильтр: подъём/спад вокруг одной частоты. */
function peaking(channels, sampleRate, freq, gainDb, Q = 0.9) {
  return filterChannels(channels, sampleRate, () => new Biquad('peaking', { freq, sr: sampleRate, gainDb, Q }));
}

/** Сведение в моно: среднее по каналам. */
function toMono(channels) {
  if (channels.length <= 1) return channels.map((c) => Float64Array.from(c));
  const out = new Float64Array(channels[0].length);
  for (let i = 0; i < out.length; i += 1) {
    let sum = 0;
    for (const channel of channels) sum += channel[i] || 0;
    out[i] = sum / channels.length;
  }
  return [out];
}

/** Жёсткий клиппинг: усиление, потом ограничение по уровню. */
function hardClip(channels, gain, ceiling = 0.99) {
  return channels.map((channel) => {
    const out = new Float64Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) {
      const value = (channel[i] || 0) * gain;
      out[i] = Math.max(-ceiling, Math.min(ceiling, value));
    }
    return out;
  });
}

/** Пик исходника по всем каналам. */
function peakOf(channels) {
  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const value = Math.abs(channel[i] || 0);
      if (value > peak) peak = value;
    }
  }
  return peak;
}

/**
 * Запас по пику с коэффициентом: масштабирует сигнал так, чтобы он не
 * упёрся в потолок, и возвращает сам коэффициент.
 *
 * ЗАЧЕМ ВОЗВРАЩАТЬ КОЭФФИЦИЕНТ. Измерение дефекта должно идти по тому
 * сигналу, который уйдёт модели. Если вариант пришлось приглушить на 3 дБ,
 * то и исходник для сравнения надо приглушить на 3 дБ — иначе в дельте
 * окажется не дефект, а разница уровней.
 */
export function limitPeakWithFactor(channels, ceiling = 0.98) {
  const peak = peakOf(channels);
  if (peak <= 0 || peak <= ceiling) return { channels, factor: 1 };
  const factor = ceiling / peak;
  return { channels: scaleChannels(channels, factor), factor };
}

/**
 * Запас по пику: масштабирует сигнал так, чтобы он не упёрся в потолок.
 *
 * ЗАЧЕМ. Дефект должен быть слышен как СПЕКТР, а не как перегруз: если
 * вариант после правки клиппит, модель скажет «clipping» — и мы измерим не
 * тот дефект. Масштабирование не меняет соотношение полос, поэтому измерение
 * дефекта остаётся честным.
 */
export function limitPeak(channels, ceiling = 0.98) {
  return limitPeakWithFactor(channels, ceiling).channels;
}

/** Суммарная энергия сигнала по измеренным полосам. */
export function totalEnergy(channels, sampleRate) {
  const bands = measureBands(channels, sampleRate);
  return Object.values(bands).reduce(
    (sum, level) => sum + (Number.isFinite(level) ? 10 ** (level / 10) : 0),
    0,
  );
}

/** Масштабирование каналов. */
export function scaleChannels(channels, gain) {
  return channels.map((channel) => {
    const out = new Float64Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) out[i] = (channel[i] || 0) * gain;
    return out;
  });
}

/**
 * Выравнивание по энергии: две стороны сравниваются при ОДИНАКОВОЙ общей
 * энергии.
 *
 * ЗАЧЕМ ИМЕННО ЭНЕРГИЯ, А НЕ ПИК. Нормировка по пику не убирает разницу
 * уровней: у варианта с поднятым низом пик выше, и после выравнивания по
 * пику весь спектр варианта смещается вниз — дельта «дефекта» тонет в общей
 * тихой подстройке. При выравнивании по энергии общий уровень одинаков, и в
 * дельте остаётся ровно форма спектра: какая полоса стала громче.
 */
export function matchEnergy(base, variant, sampleRate) {
  const baseEnergy = totalEnergy(base, sampleRate);
  const variantEnergy = totalEnergy(variant, sampleRate);
  let gain = 1;
  if (baseEnergy > 0 && variantEnergy > 0) gain = Math.sqrt(baseEnergy / variantEnergy);
  let baseOut = scaleChannels(base, 1);
  let variantOut = scaleChannels(variant, gain);
  // Общий запас по пику — одинаковый коэффициент для обеих сторон, чтобы
  // равенство энергий не нарушилось.
  const peak = Math.max(peakOf(baseOut), peakOf(variantOut));
  if (peak > 0.98) {
    const k = 0.98 / peak;
    baseOut = scaleChannels(baseOut, k);
    variantOut = scaleChannels(variantOut, k);
  }
  return { base: baseOut, variant: variantOut, gain };
}

/**
 * Перегруз с ИЗМЕРИМОЙ долей клиппинга.
 *
 * ЗАЧЕМ ПОИСК УСИЛЕНИЯ. Фиксированное усиление бессмысленно: у тихого
 * трека клиппинга не будет вообще, у громкого — половина сэмплов. Поэтому
 * усиление подбирается так, чтобы ПОДРЕЗАНО было заданное число сэмплов
 * (по умолчанию 2 %): это проверяемый дефект, а не «громче чем было».
 */
export function makeClipping(channels, { targetRatio = 0.02, ceiling = 0.99 } = {}) {
  const peak = peakOf(channels);
  if (peak <= 0) return hardClip(channels, 1, ceiling);
  let best = null;
  let lo = 1;
  let hi = 40;
  for (let step = 0; step < 18; step += 1) {
    const gain = (lo + hi) / 2;
    const variant = hardClip(channels, gain, ceiling);
    const ratio = clippingRatio(variant, ceiling);
    if (!best || Math.abs(ratio - targetRatio) < Math.abs(best.ratio - targetRatio)) {
      best = { gain, ratio, variant };
    }
    if (ratio < targetRatio) lo = gain;
    else hi = gain;
  }
  return best.variant;
}

// ЖАЛОБЫ ПО ОБЛАСТЯМ МИКСА. Широкие наборы: «модель сказала про низ» —
// это не то же самое, что «модель назвала бух», но это уже полезный сигнал.
export const COMPLAINT_REGIONS = {
  low: /\b(boomy|bloated|bloat|muddy|muffled|rumbling|rumble|boxy|blurry|excessive low|too much low|heavy low|thick low|low end|low-end|lowmid|low-mid|bass is (too|over)|sub is (too|over))\b/i,
  high: /\b(harsh|sibilant|sibilance|shrill|glaring|edgy|bright|treble|highs?|high end|high-end|aggressive top)\b/i,
  width: /\b(mono|monophonic|narrow|no stereo|lack of stereo|width|wide)\b/i,
  clipping: /\b(clipp\w*|distort\w*|overload\w*|crackl\w*)\b/i,
};

/**
 * Каталог дефектов: каждый — с измеримой величиной и ожиданием модели.
 *
 * `expect` — строгий набор (точная формулировка).
 * `region` — широкий набор (жалоба на ту же область).
 * `bands` — полосы, где дефект должен быть измерим.
 */
export const DEFECT_CATALOG = [
  {
    id: 'boomy-bass',
    title: 'избыточный низ: полка +6 дБ на 90 Гц',
    apply: (channels, sampleRate) => shelf(channels, sampleRate, 'lowshelf', 90, 6),
    expect: /\b(boomy|bloated|bloat|rumbling|rumble|excessive low|too much low|heavy low|thick low|sub is (too|over)|bass is (too|over))\b/i,
    region: 'low',
    bands: ['sub', 'low'],
    minDeltaDb: 3,
  },
  {
    id: 'muddy-lowmid',
    title: 'мутный низ-середина: пик +9 дБ на 250 Гц (Q 1.5)',
    apply: (channels, sampleRate) => peaking(channels, sampleRate, 250, 9, 1.5),
    expect: /\b(muddy|muffled|boxy|blurry|midrange|low-mid|lowmid|muddiness)\b/i,
    region: 'low',
    bands: ['lowMid'],
    minDeltaDb: 3,
  },
  {
    id: 'harsh-highs',
    title: 'резкие верха: полка +12 дБ на 4 кГц',
    apply: (channels, sampleRate) => shelf(channels, sampleRate, 'highshelf', 4000, 12),
    expect: /\b(harsh|sibilant|sibilance|shrill|glaring|edgy highs|aggressive top)\b/i,
    region: 'high',
    bands: ['high'],
    minDeltaDb: 3,
  },
  {
    id: 'no-width',
    title: 'нет ширины: сведение в моно',
    apply: (channels) => toMono(channels),
    expect: /\b(mono|monophonic|no stereo|lack of stereo|narrow)\b/i,
    region: 'width',
    bands: [],
    minDeltaDb: 0,
    // У моно нет «полосы»: дефект измеряется числом каналов.
    measure: 'channels',
  },
  {
    id: 'clipping',
    title: 'перегруз: усиление до 2 % срезанных сэмплов',
    apply: (channels) => makeClipping(channels, { targetRatio: 0.02 }),
    expect: /\b(clipp\w*|distort\w*|overload\w*|crackl\w*)\b/i,
    region: 'clipping',
    bands: [],
    minDeltaDb: 0,
    // Перегруз измеряется долей сэмплов у потолка.
    measure: 'clipping',
  },
];

/**
 * Доля сэмплов, упирающихся в потолок (измеритель перегруза).
 * @param {Array<Float64Array>} channels
 * @param {number} ceiling
 */
export function clippingRatio(channels, ceiling = 0.99) {
  let total = 0;
  let clipped = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      total += 1;
      if (Math.abs(channel[i] || 0) >= ceiling) clipped += 1;
    }
  }
  return total > 0 ? clipped / total : 0;
}

/**
 * Измерение дефекта: что изменилось в полосах относительно исходника.
 *
 * ЧТО ЗА ЧИСЛА. Основное — `band_delta_db`: изменение уровня полосы в дБ
 * (RMS-уровень полосы, абсолютные dBFS). Это буквальный вопрос «насколько
 * полоса стала громче». Дополнительно — `shape_delta_db`: то же, но после
 * выравнивания общей энергии, то есть чистая форма спектра.
 *
 * ПОЧЕМУ ОСНОВНОЕ — АБСОЛЮТНАЯ ДЕЛЬТА. Правка добавляет энергию, и общий
 * уровень микса растёт — это следствие дефекта, а не маскировка. Важно
 * другое: целевая полоса выросла СИЛЬНЕЕ остальных (селективность), иначе
 * «дефект» — это просто «микс стал громче».
 *
 * @param {Array<Float64Array>} base исходные каналы
 * @param {Array<Float64Array>} variant каналы с дефектом
 * @param {number} sampleRate
 * @param {object} defect запись каталога дефектов
 * @returns {{measured:boolean, band_delta_db:object, shape_delta_db:object, detail:object, reason?:string}}
 */
export function measureDefect(base, variant, sampleRate, defect) {
  const rawBaseBands = measureBands(base, sampleRate);
  const rawVariantBands = measureBands(variant, sampleRate);
  const rawDelta = {};
  for (const [id, level] of Object.entries(rawVariantBands)) {
    const before = rawBaseBands[id];
    rawDelta[id] = Number.isFinite(level) && Number.isFinite(before) ? Number((level - before).toFixed(2)) : null;
  }

  // Форма спектра: то же сравнение при выравненной общей энергии.
  const matched = matchEnergy(base, variant, sampleRate);
  const baseBands = measureBands(matched.base, sampleRate);
  const variantBands = measureBands(matched.variant, sampleRate);
  const shapeDelta = {};
  for (const [id, level] of Object.entries(variantBands)) {
    const before = baseBands[id];
    shapeDelta[id] = Number.isFinite(level) && Number.isFinite(before) ? Number((level - before).toFixed(2)) : null;
  }

  if (defect.measure === 'channels') {
    const detail = { base_channels: base.length, variant_channels: variant.length };
    const measured = variant.length < base.length;
    return {
      measured,
      band_delta_db: rawDelta,
      shape_delta_db: shapeDelta,
      detail,
      reason: measured ? null : 'число каналов не изменилось',
    };
  }

  if (defect.measure === 'clipping') {
    // Доля клиппинга считается на СЫРОМ варианте: нормировка уничтожила бы
    // сам дефект.
    const ratio = clippingRatio(variant);
    const baseRatio = clippingRatio(base);
    const detail = {
      clipped_ratio: Number(ratio.toFixed(5)),
      base_clipped_ratio: Number(baseRatio.toFixed(5)),
      peak_before: Number(peakOf(base).toFixed(4)),
      peak_after: Number(peakOf(variant).toFixed(4)),
    };
    const measured = ratio > 0.001 && ratio > baseRatio * 10;
    return {
      measured,
      band_delta_db: rawDelta,
      shape_delta_db: shapeDelta,
      detail,
      reason: measured ? null : `перегруз не измерился: доля клиппинга ${(ratio * 100).toFixed(3)} %`,
    };
  }

  const targetDeltas = defect.bands.map((id) => rawDelta[id]).filter((value) => Number.isFinite(value));
  const otherDeltas = Object.entries(rawDelta)
    .filter(([id]) => !defect.bands.includes(id))
    .map(([, value]) => value)
    .filter((value) => Number.isFinite(value));
  const worst = targetDeltas.length ? Math.max(...targetDeltas) : null;
  const otherMedian = otherDeltas.length ? median(otherDeltas) : 0;
  const selectivity = worst === null ? null : Number((worst - otherMedian).toFixed(2));
  const measured = worst !== null && worst >= defect.minDeltaDb && selectivity > 0.5;
  return {
    measured,
    band_delta_db: rawDelta,
    shape_delta_db: shapeDelta,
    detail: {
      worst_target_band_delta_db: worst,
      other_bands_median_delta_db: Number(otherMedian.toFixed(2)),
      selectivity_db: selectivity,
      target_bands: defect.bands,
    },
    reason: measured
      ? null
      : `целевая полоса выросла на ${worst} дБ (порог ${defect.minDeltaDb} дБ), селективность ${selectivity} дБ`,
  };
}

/** Медиана числового ряда. */
export function median(values) {
  const list = [...values].filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return 0;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

/**
 * Проверка ответа модели по ожиданию дефекта.
 *
 * @param {string[]} issues список mix_issues от модели
 * @param {object} defect запись каталога
 * @param {Set<string>} [controlIssues] жалобы на контрольном (чистом) треке
 * @returns {{strict:boolean, broad:boolean, novel:boolean, matched:string[]}}
 */
export function judgeIssues(issues, defect, controlIssues = null) {
  const list = Array.isArray(issues) ? issues : [];
  const matched = list.filter((text) => defect.expect.test(String(text)));
  const regionRe = COMPLAINT_REGIONS[defect.region];
  const broadMatched = list.filter((text) => regionRe.test(String(text)));
  const control = controlIssues instanceof Set ? controlIssues : null;
  const novel = matched.some((text) => !(control && control.has(String(text))));
  return {
    strict: matched.length > 0,
    broad: broadMatched.length > 0,
    novel,
    matched: matched.map((text) => String(text).slice(0, 200)),
  };
}
