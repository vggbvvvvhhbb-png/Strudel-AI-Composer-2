// Приёмка доезжает до ответа агента (D-173).
//
// ЧТО ПРОВЕРЯЕМ. Сквозной путь измерения: модель вызывает
// `audio_acceptance` → результат становится наблюдением → секция «Приёмка»
// в ответе и пункт чек-листа §8 перестают быть «нет данных».
//
// Рендер подставной (модуль приёмки замокан): тест проверяет проводку, а не
// браузер. Сам браузер и его честность проверяются пробником
// `scripts/probe-agent-acceptance.mjs`.

import { describe, it, expect, vi } from 'vitest';

const { completeChat, completeChatTools, streamChat } = vi.hoisted(() => ({
  completeChat: vi.fn(),
  completeChatTools: vi.fn(),
  streamChat: vi.fn(),
}));

vi.mock('../../server/llm/router.js', () => ({ completeChat, completeChatTools, streamChat }));

const ACCEPTANCE = {
  passed: true,
  errorCodes: [],
  warningCodes: ['lufs-below-corridor'],
  findings: [],
  metrics: { lufsI: -14.2, truePeakDbtp: -1.4, clipCount: 0, crestDb: 9.1 },
  rawMetrics: { lufsI: -13.4, truePeakDbtp: -0.2, clipCount: 0 },
  repeatability: { runs: 2, lufsDeltaDb: 0, passed: true },
  source: 'server-render',
  bars: 16,
  runs: 2,
  masterPreset: 'trap',
  partsMeasured: false,
  ms: 1500,
};

const { acceptTrack } = await import('../../server/agent/audio/acceptance.js');
vi.mock('../../server/agent/audio/acceptance.js', () => ({
  acceptTrack: vi.fn(),
  summarizeAcceptance: (acceptance) => `Приёмка по измерениям: ${acceptance?.passed ? 'пройдена' : 'НЕ пройдена'}. LUFS-I ${acceptance?.metrics?.lufsI}.`,
}));

const { runAgent } = await import('../../server/agent/loop.js');
const { MODES } = await import('../../server/agent/modes.js');

describe('агентный цикл: приёмка в ответе', () => {
  it('измерение попадает в ответ и в чек-лист', async () => {
    acceptTrack.mockResolvedValue(ACCEPTANCE);
    let round = 0;
    completeChatTools.mockImplementation(async () => {
      round += 1;
      if (round === 1) {
        return {
          content: null,
          toolCalls: [{
            id: 'call_1',
            name: 'audio_acceptance',
            arguments: { bars: 16, runs: 2 },
          }],
        };
      }
      return { content: '## Обоснование\nЛад F minor (знания).', toolCalls: [] };
    });

    const events = [];
    for await (const event of runAgent({
      prompt: 'проверь приёмку трека',
      mode: MODES.director.id,
      currentCode: '// trap — 140 BPM\n$KICK: s("bd")',
      env: {},
    })) {
      events.push(event);
    }

    // Инструмент вызван и измерил трек.
    expect(acceptTrack).toHaveBeenCalledTimes(1);
    expect(acceptTrack.mock.calls[0][0].code).toMatch(/\$KICK/);

    // В ответе есть секция «Приёмка» с числами измерения.
    const done = events.find((event) => event.type === 'done');
    expect(done).toBeTruthy();
    expect(done.answer).toMatch(/## Приёмка/);
    expect(done.answer).toMatch(/LUFS-I -14\.2/);

    // Пункт чек-листа §8 — «ok», а не «нет данных».
    const item = done.checklist.findings.find((finding) => finding.id === 'acceptance');
    expect(item.status).toBe('ok');
    expect(item.detail).toMatch(/пройдена/);
  });

  it('error-коды приёмки доходят до протокола отказов и в ответ', async () => {
    acceptTrack.mockResolvedValue({
      ...ACCEPTANCE,
      passed: false,
      errorCodes: ['true-peak-over'],
      warningCodes: [],
    });
    let round = 0;
    completeChatTools.mockImplementation(async () => {
      round += 1;
      if (round === 1) {
        return {
          content: null,
          toolCalls: [{ id: 'call_1', name: 'audio_acceptance', arguments: { bars: 16, runs: 1 } }],
        };
      }
      return { content: '## Обоснование\nЛад F minor (знания).', toolCalls: [] };
    });

    const events = [];
    for await (const event of runAgent({
      prompt: 'проверь приёмку трека',
      mode: MODES.director.id,
      currentCode: '// trap — 140 BPM\n$KICK: s("bd")',
      env: {},
    })) {
      events.push(event);
    }

    const done = events.find((event) => event.type === 'done');
    const item = done.checklist.findings.find((finding) => finding.id === 'acceptance');
    expect(item.status).toBe('fail');
    expect(item.detail).toMatch(/true-peak-over/);
    // Протокол отказов §5: приёмка не пройдена — пользователь должен услышать.
    expect(done.answer).toMatch(/приёмка/i);
  });
});
