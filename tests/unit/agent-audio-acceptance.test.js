// Приёмка звука в контуре агента (D-173).
//
// ЧТО ПРОВЕРЯЕМ.
// 1. Приёмку агент умеет считать сам: тот же DSP-ядро, та же мастер-цепь
//    студии, те же проверки Audio QA. Рендер в тесте подставной — браузер
//    в unit-тесте не нужен, а DSP настоящий.
// 2. Чек-лист §8 перестаёт быть «нет данных»: пункт «Этап 8» становится
//    «ok» или «fail» по измерению, а не по обещанию.
// 3. Error-коды приёмки доходят до протокола отказов (§5) и до секции
//    «Приёмка» ответа.
// 4. Границы измерения видны: один рендер — повторяемость «нет данных»,
//    послойные метрики не измеряются.

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { encodeWav } from '../../src/core/wav.js';
import { ACCEPTANCE } from '../../src/audio/metrics-report.js';
import { runChecklist } from '../../server/agent/answer/contract.js';
import { finalizeAnswer, renderDeterministicAnswer } from '../../server/agent/answer/finalize.js';
import { factsFromResult } from '../../server/agent/answer/protocol.js';
import { acceptTrack, summarizeAcceptance } from '../../server/agent/audio/acceptance.js';
import { runTool } from '../../server/agent/tools.js';

const SR = 48000;

/**
 * WAV с заданным уровнем: синус фиксированной амплитуды.
 *
 * @param {number} amplitude амплитуда (1.0 — полная шкала)
 * @param {number} seconds длительность
 * @returns {ArrayBuffer}
 */
function toneWav(amplitude, seconds = 2) {
  const frames = Math.round(SR * seconds);
  const left = new Float64Array(frames);
  const right = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const value = amplitude * Math.sin((2 * Math.PI * 220 * i) / SR);
    left[i] = value;
    right[i] = value;
  }
  return encodeWav([left, right], SR);
}

/** Подставной рендер: отдаёт WAV заданного уровня. */
function fakeRender(amplitude) {
  return async () => ({ wav: Buffer.from(toneWav(amplitude)), sampleRate: SR });
}

/**
 * WAV-«пила»: сигнал с большим межсэмпловым перегрузом.
 *
 * Нужна для блокирующего случая приёмки: после D-174 мастер-цепь держит потолок
 * даже для синуса полной шкалы (лимитер ограничивает sample-пик, true peak
 * после мастера ≤ −1 dBTP), и ошибку `true-peak-over` может дать только
 * сигнал, у которого пик между отсчётами выше пика отсчёта.
 *
 * @param {number} amplitude амплитуда
 * @param {number} frequency частота, Гц
 * @param {number} seconds длительность
 * @returns {ArrayBuffer}
 */
function sawWav(amplitude, frequency = 1000, seconds = 2) {
  const frames = Math.round(SR * seconds);
  const left = new Float64Array(frames);
  const right = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const phase = ((i * frequency) / SR) % 1;
    const value = amplitude * (2 * phase - 1);
    left[i] = value;
    right[i] = value;
  }
  return encodeWav([left, right], SR);
}

/** Подставной рендер с межсэмпловым перегрузом. */
function fakeSawRender(amplitude) {
  return async () => ({ wav: Buffer.from(sawWav(amplitude)), sampleRate: SR });
}

describe('приёмка: агент меряет трек сам', () => {
  it('тихий трек проходит приёмку: ошибок нет, повторяемость измерена', async () => {
    const acceptance = await acceptTrack({
      code: '// trap — 140 BPM\n$KICK: s("bd")',
      bars: 4,
      runs: 2,
      render: fakeRender(0.05),
    });
    expect(acceptance.passed).toBe(true);
    expect(acceptance.errorCodes).toEqual([]);
    expect(acceptance.repeatability.runs).toBe(2);
    expect(acceptance.repeatability.passed).toBe(true);
    expect(acceptance.repeatability.lufsDeltaDb).toBe(0);
    expect(acceptance.source).toBe('server-render');
    // Послойные метрики не измеряются — и это сказано, а не выдано за 0.
    expect(acceptance.partsMeasured).toBe(false);
  });

  it('громкий трек не проходит приёмку: true peak выше потолка', async () => {
    const acceptance = await acceptTrack({
      code: '// trap — 140 BPM\n$KICK: s("bd")',
      bars: 4,
      runs: 1,
      render: fakeSawRender(1.0),
    });
    // Лимитер мастера держит ОБРАЗЦЫ под полной шкалой, поэтому клиппинга нет:
    // превышается истинный пик (межсэмпловый) — это и есть блокирующий код.
    expect(acceptance.passed).toBe(false);
    expect(acceptance.errorCodes).toContain('true-peak-over');
    expect(acceptance.metrics.clipCount).toBe(0);
  });

  it('полная шкала синусом приёмку проходит: мастер держит потолок (D-174)', async () => {
    const acceptance = await acceptTrack({
      code: '// trap — 140 BPM\n$KICK: s("bd")',
      bars: 4,
      runs: 1,
      render: fakeRender(1.0),
    });
    // После калибровки (D-174) цепочка не пропускает true peak выше потолка
    // приёмки: блокирующий случай — сигнал с межсэмпловым перегрузом (тест выше).
    expect(acceptance.errorCodes).not.toContain('true-peak-over');
    expect(acceptance.metrics.truePeakDbtp).toBeLessThanOrEqual(ACCEPTANCE.truePeakCeilingDbtp + 0.01);
  });

  it('один рендер — повторяемость «нет данных», а не «пройдена»', async () => {
    const acceptance = await acceptTrack({
      code: '// trap — 140 BPM\n$KICK: s("bd")',
      bars: 4,
      runs: 1,
      render: fakeRender(0.05),
    });
    expect(acceptance.repeatability).toBeNull();
    expect(acceptance.runs).toBe(1);
  });

  it('мастер-цепь студии применена: пик не выше потолка', async () => {
    const acceptance = await acceptTrack({
      code: '// trap — 140 BPM\n$KICK: s("bd")',
      bars: 4,
      runs: 1,
      render: fakeRender(0.99),
    });
    // Сырой сигнал у потолка, а после мастера — под ним.
    expect(acceptance.rawMetrics.truePeakDbtp).toBeGreaterThan(-1);
    expect(acceptance.metrics.truePeakDbtp).toBeLessThanOrEqual(ACCEPTANCE.truePeakCeilingDbtp + 0.01);
  });

  it('сводка называет границы измерения, а не только «пройдено»', async () => {
    const acceptance = await acceptTrack({
      code: '// trap — 140 BPM\n$KICK: s("bd")',
      bars: 4,
      runs: 2,
      render: fakeRender(0.05),
    });
    const text = summarizeAcceptance(acceptance);
    expect(text).toMatch(/LUFS-I/);
    expect(text).toMatch(/true peak/);
    expect(text).toMatch(/Повторяемость/);
    expect(text).toMatch(/послойные метрики не измерялись/);
    expect(text).toMatch(/рендер на сервере/);
  });
});

describe('чек-лист §8: пункт «Этап 8» перестаёт быть «нет данных»', () => {
  const acceptance = {
    passed: true,
    errorCodes: [],
    warningCodes: ['lufs-below-corridor'],
    metrics: { lufsI: -20.5, truePeakDbtp: -2.08, clipCount: 0 },
    repeatability: { runs: 2, lufsDeltaDb: 0, passed: true },
    source: 'server-render',
    bars: 16,
    masterPreset: 'trap',
  };

  it('измерение есть — пункт «ok»', () => {
    const { findings } = runChecklist({ text: '## Обоснование\nA minor (знания)', acceptance });
    const item = findings.find((finding) => finding.id === 'acceptance');
    expect(item.status).toBe('ok');
    expect(item.detail).toMatch(/пройдена/);
  });

  it('error-коды есть — пункт «fail»', () => {
    const { findings } = runChecklist({
      text: '## Обоснование\nA minor (знания)',
      acceptance: { ...acceptance, passed: false, errorCodes: ['true-peak-over'] },
    });
    const item = findings.find((finding) => finding.id === 'acceptance');
    expect(item.status).toBe('fail');
    expect(item.detail).toMatch(/true-peak-over/);
  });

  it('повторяемость не измерена — это видно в детали пункта', () => {
    const { findings } = runChecklist({
      text: '## Обоснование\nA minor (знания)',
      acceptance: { ...acceptance, repeatability: null },
    });
    const item = findings.find((finding) => finding.id === 'acceptance');
    expect(item.status).toBe('ok');
    expect(item.detail).toMatch(/повторяемость не измерена/);
  });
});

describe('приёмка доходит до ответа', () => {
  const acceptance = {
    passed: true,
    errorCodes: [],
    warningCodes: [],
    metrics: { lufsI: -14.2, truePeakDbtp: -1.4, clipCount: 0 },
    repeatability: { runs: 2, lufsDeltaDb: 0, passed: true },
    source: 'server-render',
    bars: 16,
    masterPreset: 'trap',
  };

  it('факты инструмента несут измерение', () => {
    const facts = factsFromResult('audio_acceptance', { ok: true, passed: true, acceptance });
    expect(facts.acceptance).toBe(acceptance);
    expect(facts.acceptancePassed).toBe(true);
  });

  it('error-коды приёмки попадают в протокол отказов', () => {
    const facts = factsFromResult('audio_acceptance', {
      ok: true,
      passed: false,
      acceptance,
      qaErrorCodes: ['true-peak-over'],
    });
    expect(facts.qaErrorCodes).toEqual(['true-peak-over']);
  });

  it('ответ без модели получает секцию «Приёмка» с числами', () => {
    const text = renderDeterministicAnswer({
      goal: 'собрать бит',
      observations: [],
      acceptance,
    });
    expect(text).toMatch(/## Приёмка/);
    expect(text).toMatch(/-14\.2 LUFS-I/);
    expect(text).toMatch(/Повторяемость/);
  });

  it('ответ модели дополняется измерением, если секции нет', () => {
    const finalized = finalizeAnswer({
      answer: '## Обоснование\nЛад A minor (знания).',
      mode: 'composer',
      observations: [],
      acceptance,
    });
    expect(finalized.text).toMatch(/## Приёмка/);
    expect(finalized.checklist.findings.find((finding) => finding.id === 'acceptance').status).toBe('ok');
  });

  it('без измерения пункт остаётся «нет данных»', () => {
    const finalized = finalizeAnswer({
      answer: '## Обоснование\nЛад A minor (знания).',
      mode: 'composer',
      observations: [],
    });
    expect(finalized.text).not.toMatch(/## Приёмка/);
    expect(finalized.checklist.findings.find((finding) => finding.id === 'acceptance').status).toBe('no-data');
  });
});

describe('инструмент audio_acceptance', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('без кода трека честно отказывает, а не выдумывает приёмку', async () => {
    const result = await runTool('audio_acceptance', { bars: 4, runs: 1 }, { env: {} });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/нечего мерить/);
  });
});
