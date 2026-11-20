// Пресеты мастер-цепочки по стилям.
//
// ЗНАЧЕНИЯ — ИЗМЕРЕНЫ, А НЕ ПОДОБРАНЫ НА ГЛАЗ (D-174, E-055).
// Пробник `npm run probe:presets` рендерит три опорных трека (trap 13 дорожек,
// cinematic 58, ambient 10), прогоняет по ним все пресеты и выбирает параметры
// по измеренному результату. До правки пороги стояли на −18…−24 дБ, а пики
// треков движка близки к 0 dBFS: glue-компрессор срезал на пиках 11…14 дБ и
// съедал 4.8…10.1 дБ интегральной громкости — мастеризованный трек выпадал
// из коридора приёмки (LUFS-I −18.9…−22.6 при коридоре −16…−12).
//
// Правила, общие для пресетов (все измерены, E-055):
//   - потеря интегральной громкости на мастере 1…3 дБ (запас 0.2 дБ от
//     нижней границы) — это «GR 1–3 дБ» в измеримом виде;
//   - мастеризованный LUFS-I — в коридоре приёмки −16…−12 (цель −14);
//   - потолок лимитера ограничивает SAMPLE-пик, а приёмка смотрит на TRUE
//     PEAK: потолок −1.2 dBFS измерен так, что true peak после мастера
//     остаётся ≤ −1 dBTP (потолок приёмки);
//   - lookahead 5 мс (окно 4–16 мс по §7);
//   - glue-компрессор мягкий: ratio ≤ 4;
//   - полочные фильтры не трогают середину: ±3 дБ максимум.
//
// ПОЧЕМУ ПОРОГИ ПОЧТИ ОДИНАКОВЫЕ. Порог задан в абсолютных dBFS, а все опорные
// треки движка собираются около −13 LUFS-I с пиками у 0 dBFS. Поэтому
// калибровка и сошлась к −10…−11 дБ: различие стилей осталось в EQ, ratio и
// времени реакции, а не в пороге.
//
// ГРАНИЦА ЗАМЕРА. Три опорных трека — это три трека. Обобщение на все жанры —
// «нет данных», пока не измерены другие. Пресеты не «правильные вообще»:
// они правильны на измеренном материале.
//
// ИСТОРИЯ. До D-174 действовало исключение D-121: оркестровый пресет с
// порогом −7 дБ и makeup +1 дБ. По замеру (E-055) оно больше не нужно:
// порог −11 с makeup 0 даёт ту же потерю громкости (1.4…2.7 дБ), но не
// поднимает трек на 1 дБ.

export const MASTER_PRESETS = {
  flat: {
    id: 'flat',
    label: 'Нейтральный',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −11: по замеру потеря 1.3…2.4 дБ, LUFS-I −15.19…−14.40.
      comp: { thresholdDb: -11, ratio: 3, kneeDb: 6, attackMs: 20, releaseMs: 200 },
      eq: { lowShelfHz: 120, lowShelfDb: 0, highShelfHz: 8000, highShelfDb: 0 },
    },
  },
  lofi: {
    id: 'lofi',
    label: 'Lo-fi',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.4…2.1 дБ, LUFS-I −14.67…−14.50.
      comp: { thresholdDb: -10, ratio: 3, kneeDb: 6, attackMs: 25, releaseMs: 220 },
      // Тёплый низ, чуть приглушённая верха: у lo-fi верх обычно мягкий.
      eq: { lowShelfHz: 160, lowShelfDb: 1.5, highShelfHz: 7000, highShelfDb: -1 },
    },
  },
  techno: {
    id: 'techno',
    label: 'Techno',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.3…2.1 дБ, LUFS-I −14.62…−14.46.
      comp: { thresholdDb: -10, ratio: 3, kneeDb: 4, attackMs: 15, releaseMs: 180 },
      eq: { lowShelfHz: 100, lowShelfDb: 1, highShelfHz: 9000, highShelfDb: 1 },
    },
  },
  house: {
    id: 'house',
    label: 'House',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.4…2.1 дБ, LUFS-I −14.69…−14.53.
      comp: { thresholdDb: -10, ratio: 3, kneeDb: 6, attackMs: 20, releaseMs: 200 },
      eq: { lowShelfHz: 120, lowShelfDb: 0.5, highShelfHz: 8000, highShelfDb: 0.5 },
    },
  },
  ambient: {
    id: 'ambient',
    label: 'Ambient',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Мягче glue: у эмбиентных треков динамика и так широкая.
      // Порог −10: по замеру потеря 1.3…1.7 дБ, LUFS-I −14.48…−14.22 —
      // самый щадящий пресет (максимум GR 3.96 дБ против 6…7 у остальных).
      comp: { thresholdDb: -10, ratio: 2, kneeDb: 8, attackMs: 40, releaseMs: 300 },
      eq: { lowShelfHz: 100, lowShelfDb: -0.5, highShelfHz: 10000, highShelfDb: 1 },
    },
  },
  dnb: {
    id: 'dnb',
    label: 'Drum & Bass',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.3…2.1 дБ, LUFS-I −14.62…−14.46.
      comp: { thresholdDb: -10, ratio: 3, kneeDb: 4, attackMs: 15, releaseMs: 180 },
      eq: { lowShelfHz: 90, lowShelfDb: 1, highShelfHz: 9000, highShelfDb: 0.5 },
    },
  },
  synthwave: {
    id: 'synthwave',
    label: 'Synthwave',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.5…2.2 дБ, LUFS-I −14.79…−14.61.
      comp: { thresholdDb: -10, ratio: 3.5, kneeDb: 5, attackMs: 20, releaseMs: 200 },
      eq: { lowShelfHz: 110, lowShelfDb: 0.5, highShelfHz: 9000, highShelfDb: 1.5 },
    },
  },
  trap: {
    id: 'trap',
    label: 'Trap',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.5…2.3 дБ, LUFS-I −14.84…−14.63.
      // До правки было −18: потеря 6.9…8.3 дБ и LUFS-I −20.8…−20.1.
      comp: { thresholdDb: -10, ratio: 4, kneeDb: 4, attackMs: 10, releaseMs: 160 },
      eq: { lowShelfHz: 80, lowShelfDb: 1, highShelfHz: 11000, highShelfDb: 1.5 },
    },
  },
  jazz: {
    id: 'jazz',
    label: 'Jazz',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Минимум компрессии: у джаза важен динамический разброс.
      // Порог −10: по замеру потеря 1.3…1.7 дБ, LUFS-I −14.46…−14.21.
      comp: { thresholdDb: -10, ratio: 2, kneeDb: 8, attackMs: 40, releaseMs: 300 },
      eq: { lowShelfHz: 120, lowShelfDb: 0, highShelfHz: 8000, highShelfDb: 0.5 },
    },
  },
  rock: {
    id: 'rock',
    label: 'Rock',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.4…2.1 дБ, LUFS-I −14.70…−14.54.
      comp: { thresholdDb: -10, ratio: 3, kneeDb: 6, attackMs: 20, releaseMs: 200 },
      eq: { lowShelfHz: 110, lowShelfDb: 0.5, highShelfHz: 8000, highShelfDb: 1 },
    },
  },
  cinematic: {
    id: 'cinematic',
    label: 'Cinematic',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −10: по замеру потеря 1.5…2.2 дБ, LUFS-I −14.78…−14.63.
      comp: { thresholdDb: -10, ratio: 3, kneeDb: 6, attackMs: 30, releaseMs: 250 },
      eq: { lowShelfHz: 90, lowShelfDb: 1, highShelfHz: 9000, highShelfDb: 0.5 },
    },
  },
  orchestral: {
    id: 'orchestral',
    label: 'Оркестр',
    source: 'measured',
    params: {
      ceilingDb: -1.2,
      lookaheadMs: 5,
      // Порог −11, makeup 0: по замеру потеря 1.4…2.7 дБ, LUFS-I
      // −15.54…−14.48. Исключение D-121 (порог −7 и makeup +1) больше не
      // нужно: плотный микс не жмётся, а громкость не задирается на 1 дБ.
      comp: { thresholdDb: -11, ratio: 4, kneeDb: 6, attackMs: 30, releaseMs: 250 },
      eq: { lowShelfHz: 90, lowShelfDb: 0, highShelfHz: 9000, highShelfDb: 0 },
    },
  },
};

/** Пресет по стилю; неизвестный стиль → нейтральный. */
export function masterPresetFor(style) {
  return MASTER_PRESETS[style] ?? MASTER_PRESETS.flat;
}

/** Стиль спека (`lo-fi`) → идентификатор пресета (`lofi`). */
const STYLE_ALIASES = { 'lo-fi': 'lofi', 'drum-and-bass': 'dnb' };

/**
 * Пресет мастера по коду трека.
 *
 * Стиль читается из первой строки компилятора (`// cinematic — 90 BPM, …`).
 * Оркестровый пресет включается, когда стиль cinematic/orchestral и партий
 * много (≥24): плотный оркестр нельзя жать порогом −20 дБ (D-121).
 * Малый cinematic-состав остаётся на обычном cinematic-пресете.
 *
 * @param {string} code
 * @returns {object} пресет из MASTER_PRESETS
 */
export function masterPresetForCode(code) {
  const text = String(code ?? '');
  const style = (/^[ \t]*\/\/[ \t]*([a-z-]+)/i.exec(text)?.[1] ?? '').toLowerCase();
  const parts = (text.match(/^[ \t]*[_S]?\$[ \t]*[A-Za-z]\w*[ \t]*:/gm) ?? []).length;
  if ((style === 'cinematic' || style === 'orchestral') && parts >= 24) {
    return MASTER_PRESETS.orchestral;
  }
  return masterPresetFor(STYLE_ALIASES[style] ?? style);
}
