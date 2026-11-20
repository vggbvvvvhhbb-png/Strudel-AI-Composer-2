// Приёмка звука в контуре агента (D-173).
//
// ЗАЧЕМ. Пункт §8 «Этап 8» был «нет данных»: приёмку считала студия в
// браузере, а агент о ней не знал и в ответе писал, что звук не измерялся.
// Теперь агент может измерить трек сам — тем же кодом, которым считает
// студия.
//
// ЧЕСТНОСТЬ (главное в этом модуле).
// 1. ТОТ ЖЕ КОНТУР, НЕ ПОХОЖИЙ. Рендер — headless-Chromium со Strudel
//    (тот же движок и тот же fingerprint, что у гейта L0 и у демо-оперы),
//    мастер-цепь — пресет по стилю из `masterPresetForCode` (тот же выбор,
//    что делает студия), метрики — `buildMetricsReport` (тот же DSP-ядро),
//    проверки — `runAudioQa` (тот же список кодов и порогов).
// 2. ГРАНИЦЫ ИЗМЕРЕНИЯ ВИДНЫ В РЕЗУЛЬТАТЕ. Рендер ограничен числом тактов:
//    приёмка — это фрагмент трека, а не весь трек. Послойные метрики не
//    измеряются (рендер идёт одним миксом) — `partsMeasured: false`.
// 3. ПОВТОРЯЕМОСТЬ — ВТОРОЙ РЕНДЕР. Без него `repeatability` = null и
//    «нет данных»: нельзя сказать «Этап 8 пройден», если детерминизм не
//    проверен (промт §Этап 8, п. 2).

import { decodeWav } from '../../../src/core/wav.js';
import { MasterChain } from '../../../src/audio/dsp/master.js';
import { buildMetricsReport, ACCEPTANCE } from '../../../src/audio/metrics-report.js';
import { masterPresetForCode } from '../../../src/audio/master-presets.js';
import { runAudioQa, splitFindings } from '../../../src/audio/qa.js';

import { getRenderWorker, enqueueRender } from '../../deepdive/render/pool.js';

/** Сколько тактов максимум: приёмка длиннее — дорогой рендер без пользы. */
export const MAX_BARS = 32;

/**
 * Рендер через общий пул воркера (тот же браузер, что у разбора треков).
 *
 * @param {string} code
 * @param {{bars?:number, bpm?:number|null}} options
 * @returns {Promise<{wav:Buffer, sampleRate:number, wallMs:number}>}
 */
export async function renderViaPool(code, { bars = 16, bpm = null } = {}) {
  const worker = await getRenderWorker();
  // cps — циклы в секунду: cps = bpm / 240 (один такт = четыре доли).
  const cps = bpm ? Number(bpm) / 240 : 0.5;
  const result = await enqueueRender(() => worker.render({
    code,
    fromCycle: 0,
    toCycle: bars,
    cps,
    wantWav: true,
    wantEvents: false,
  }));
  if (!result?.ok || !result.wav) throw new Error('рендер не удался');
  return { wav: result.wav, sampleRate: result.sampleRate, wallMs: result.wallMs ?? null };
}

/**
 * Мастеризует каналы тем же пресетом, что выбирает студия.
 *
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {object} preset пресет из MASTER_PRESETS
 * @returns {Float64Array[]} каналы после мастер-цепочки
 */
export function masterChannels(channels, sampleRate, preset) {
  const left = Float32Array.from(channels[0]);
  const right = Float32Array.from(channels[1] ?? channels[0]);
  const chain = new MasterChain(sampleRate, preset.params);
  const [outL, outR] = chain.process(left, right);
  return [outL, outR];
}

/**
 * Приёмка трека: рендер → мастер → метрики → проверки.
 *
 * @param {{
 *   code: string,
 *   bars?: number,
 *   bpm?: number|null,
 *   runs?: number,
 *   render?: Function,
 *   masterPresetFor?: Function,
 * }} options
 * @returns {Promise<object>} результат приёмки
 */
export async function acceptTrack({
  code,
  bars = 16,
  bpm = null,
  runs = 2,
  render = renderViaPool,
  masterPresetFor = masterPresetForCode,
} = {}) {
  const text = String(code ?? '');
  if (!text.trim()) throw new Error('нет кода трека');
  const take = Math.max(1, Math.min(MAX_BARS, Number(bars) || 16));
  const runCount = Math.max(1, Math.min(2, Number(runs) || 2));

  const preset = masterPresetFor(text);
  const startedAt = Date.now();
  const renders = [];
  for (let i = 0; i < runCount; i += 1) {
    const { wav, sampleRate } = await render(text, { bars: take, bpm });
    const decoded = decodeWav(new Uint8Array(wav));
    const raw = decoded.channels.map((channel) => Float64Array.from(channel));
    const mastered = masterChannels(decoded.channels, decoded.sampleRate || sampleRate, preset);
    renders.push({
      channels: mastered,
      raw,
      sampleRate: decoded.sampleRate || sampleRate,
      lufsI: null,
    });
  }

  // Повторяемость: два рендера одного кода — расхождение по громкости.
  let repeatability = null;
  if (renders.length >= 2) {
    const [a, b] = renders;
    const reportA = buildMetricsReport(a.channels, a.sampleRate, { renderMode: 'offline' });
    const reportB = buildMetricsReport(b.channels, b.sampleRate, { renderMode: 'offline' });
    const lufsA = reportA.lufsI;
    const lufsB = reportB.lufsI;
    if (Number.isFinite(lufsA) && Number.isFinite(lufsB)) {
      const delta = Math.abs(lufsA - lufsB);
      repeatability = {
        runs: 2,
        lufsDeltaDb: Number(delta.toFixed(3)),
        passed: delta <= ACCEPTANCE.repeatabilityLufsDeltaDb,
      };
    }
  }

  const report = buildMetricsReport(renders[0].channels, renders[0].sampleRate, {
    renderMode: 'offline',
    repeatability,
  });
  // Сырой микс — до мастер-цепочки. Он нужен, чтобы отличить две разные
  // причины тихого трека: «собрали тихо» и «мастер задавил громкость»
  // (тот же эффект, что описан в §1.4 отчёта по демо-опере).
  const rawReport = buildMetricsReport(renders[0].raw, renders[0].sampleRate, { renderMode: 'offline' });
  const findings = runAudioQa(report, { acceptance: ACCEPTANCE });
  const { errors, warnings } = splitFindings(findings);

  return {
    passed: errors.length === 0,
    errorCodes: errors.map((finding) => finding.code),
    warningCodes: warnings.map((finding) => finding.code),
    findings: findings.map((finding) => ({
      code: finding.code,
      severity: finding.severity,
      label: finding.label,
      hint: finding.hint,
    })),
    metrics: {
      lufsI: report.lufsI ?? null,
      lufsM: report.lufsM ?? null,
      lufsS: report.lufsS ?? null,
      truePeakDbtp: report.truePeakDbtp ?? null,
      peakDbfs: report.peakDbfs ?? null,
      clipCount: report.clipCount ?? null,
      crestDb: report.crestDb ?? null,
      silence: report.silence ?? null,
      bands: report.bands ?? null,
    },
    // Сырой микс, до мастера: −20 LUFS здесь и −14 после мастера означают
    // «мастер задавил», а не «собрали тихо».
    rawMetrics: {
      lufsI: rawReport.lufsI ?? null,
      truePeakDbtp: rawReport.truePeakDbtp ?? null,
      clipCount: rawReport.clipCount ?? null,
    },
    repeatability,
    // Происхождение чисел — обязательно: это не «качество трека вообще»,
    // а измерение конкретного фрагмента конкретного рендера.
    source: 'server-render',
    bars: take,
    runs: runCount,
    masterPreset: preset.id,
    engineVersion: report.engineVersion ?? null,
    // Послойные метрики не измерялись: рендер идёт одним миксом.
    partsMeasured: false,
    ms: Date.now() - startedAt,
  };
}

/**
 * Человекочитаемая сводка приёмки — для ответа агента и панели.
 *
 * @param {object} acceptance
 * @returns {string}
 */
export function summarizeAcceptance(acceptance) {
  if (!acceptance || typeof acceptance !== 'object') return '';
  const m = acceptance.metrics ?? {};
  const lines = [];
  const lufs = Number.isFinite(m.lufsI) ? `${m.lufsI} LUFS-I` : 'нет данных';
  const peak = Number.isFinite(m.truePeakDbtp) ? `${m.truePeakDbtp} dBTP` : 'нет данных';
  lines.push(`Приёмка по измерениям: ${acceptance.passed ? 'пройдена' : 'НЕ пройдена'}.`);
  lines.push(`Громкость: ${lufs} (коридор ${ACCEPTANCE.lufsCorridor[0]}…${ACCEPTANCE.lufsCorridor[1]}), true peak: ${peak} (потолок ${ACCEPTANCE.truePeakCeilingDbtp} dBTP), клиппинг: ${m.clipCount ?? 'нет данных'}.`);
  const raw = acceptance.rawMetrics ?? {};
  if (Number.isFinite(raw.lufsI) && Number.isFinite(m.lufsI)) {
    lines.push(`Сырой микс до мастера: ${raw.lufsI} LUFS-I, ${raw.truePeakDbtp} dBTP.`);
  }
  if (acceptance.repeatability) {
    lines.push(`Повторяемость: ${acceptance.repeatability.runs} рендера, Δ ${acceptance.repeatability.lufsDeltaDb} LU (порог ${ACCEPTANCE.repeatabilityLufsDeltaDb}) — ${acceptance.repeatability.passed ? 'пройдена' : 'НЕ пройдена'}.`);
  } else {
    lines.push('Повторяемость: нет данных (сделан один рендер).');
  }
  if (acceptance.errorCodes?.length) {
    lines.push(`Ошибки приёмки: ${acceptance.errorCodes.join(', ')}.`);
  }
  if (acceptance.warningCodes?.length) {
    lines.push(`Предупреждения: ${acceptance.warningCodes.join(', ')}.`);
  }
  lines.push(`Источник: рендер на сервере, ${acceptance.bars} ${pluralBars(acceptance.bars)}, пресет мастера «${acceptance.masterPreset}»; послойные метрики не измерялись.`);
  return lines.join('\n');
}

/**
 * Правильное окончание: 1 такт, 2–4 такта, 5+ тактов.
 *
 * @param {number} n
 * @returns {string}
 */
function pluralBars(n) {
  const abs = Math.abs(Number(n) || 0);
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return 'такт';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'такта';
  return 'тактов';
}
