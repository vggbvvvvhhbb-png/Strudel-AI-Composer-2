// Клиент MOSS-Audio и его подключение к циклу самоулучшения.
//
// ЧТО ТУТ ПРОВЕРЯЕТСЯ.
//   1. Клиент ходит в сервис без глобального fetch (у undici свои таймауты)
//      и честно разбирает ответы: JSON, сырые байты, таймаут, недоступность.
//   2. Оценка никогда не превращается в измерение: её числа помечены,
//      а операции по-прежнему подтверждаются только измерениями.
//   3. Деградация: сервис молчит — цикл продолжает работать на измерениях,
//      а в честности итерации появляется «нет данных», а не нули.
//
// Сеть не вызывается: сервис MOSS подменён локальным http-сервером.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mossHealth,
  mossAnalyzeFile,
  mossAnalyzeBytes,
  MossError,
} from '../../server/deepdive/moss/client.js';
import {
  assessAudio,
  extractEstimates,
  diffAssessments,
  normalizeAssessment,
} from '../../server/deepdive/moss/assessment.js';
import { refineTwin } from '../../server/deepdive/refine.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../..');

let server;
let baseUrl;
let lastRequest = null;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const route = req.url.split('?')[0];
      lastRequest = {
        route,
        method: req.method,
        contentType: req.headers['content-type'] || null,
        filename: req.headers['x-filename'] || null,
        body: Buffer.concat(chunks),
      };
      if (route.startsWith('/slow')) {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }, 1500);
        return;
      }
      const payload = route === '/health'
        ? {
            ok: true,
            status: 'ready',
            model: 'OpenMOSS-Team/MOSS-Audio-4B-Instruct (local, 4-bit nf4)',
            device: 'NVIDIA GeForce RTX 2060 SUPER',
            vram_alloc_mb: 3712.7,
            vram_total_mb: 8191.7,
          }
        : {
            ok: true,
            text: 'The track is at 92 BPM in C minor with punchy drums and a warm bass.',
            audio_seconds: 15.0,
            new_tokens: 120,
            elapsed_s: 8.3,
            tokens_per_s: 14.5,
            vram_peak_mb: 3712.7,
          };
      const body = JSON.stringify(payload);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('клиент MOSS-Audio', () => {
  it('не использует глобальный fetch: у undici headersTimeout 300 с', () => {
    const source = readFileSync(join(root, 'server/deepdive/moss/client.js'), 'utf8');
    expect(source, 'клиент MOSS не должен ходить через fetch(…)').not.toMatch(/\bfetch\s*\(/);
    expect(source, 'клиент MOSS должен ходить через node:http/node:https').toMatch(/node:https?/);
  });

  it('читает состояние сервиса', async () => {
    const health = await mossHealth({ baseUrl });
    expect(health.status).toBe('ready');
    expect(health.device).toContain('RTX 2060');
    expect(health.vram_alloc_mb).toBeGreaterThan(0);
  });

  it('анализирует файл по пути и отдаёт текст вместе с числами замера', async () => {
    const result = await mossAnalyzeFile('/tmp/track.wav', { baseUrl, prompt: 'Describe.' });
    expect(result.text).toMatch(/92 BPM/);
    expect(result.new_tokens).toBe(120);
    expect(result.tokens_per_s).toBe(14.5);
    const body = JSON.parse(lastRequest.body.toString('utf8'));
    expect(body.audio_path).toBe('/tmp/track.wav');
    expect(body.prompt).toBe('Describe.');
  });

  it('анализирует байты: сырое тело audio/wav и имя файла в заголовке', async () => {
    const wav = Buffer.from('RIFF....WAVE', 'utf8');
    const result = await mossAnalyzeBytes(wav, { baseUrl, filename: 'candidate.wav' });
    expect(result.text).toMatch(/92 BPM/);
    expect(lastRequest.method).toBe('POST');
    expect(lastRequest.contentType).toBe('audio/wav');
    expect(lastRequest.filename).toBe('candidate.wav');
    expect(lastRequest.body.equals(wav)).toBe(true);
  });

  it('таймаут обрывает ожидание с понятным текстом', async () => {
    await expect(
      mossAnalyzeFile('/tmp/track.wav', { baseUrl: `${baseUrl}/slow`, timeoutMs: 300 }),
    ).rejects.toThrow(/не ответил за/);
  });

  it('недоступный сервис — понятная ошибка, а не стектрейс', async () => {
    await expect(
      mossHealth({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 1000 }),
    ).rejects.toThrow(/Сервис MOSS недоступен/);
    await expect(mossHealth({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 1000 })).rejects.toBeInstanceOf(MossError);
  });
});

describe('оценка звука', () => {
  it('числа из текста помечены как оценка, а не измерение', () => {
    const estimates = extractEstimates('Tempo is 92 BPM in C minor, 4/4 time.');
    // Регулярка осталась для исторического замера E-056, но в оценку
    // эти числа не попадают (D-176).
    expect(estimates.tempo_bpm).toBe(92);
    // Свободный текст — это режим format: 'text' (без JSON-разбора).
    const assessment = normalizeAssessment(
      { text: 'Tempo is 92 BPM in C minor.', new_tokens: 10 },
      { format: 'text' },
    );
    expect(assessment.measured).toBe(false);
    expect(assessment.available).toBe(true);
    expect(assessment.note).toMatch(/не измерение/);
  });

  it('темп и тональность вырезаны из оценки: модель их не измеряет (D-176)', () => {
    const assessment = normalizeAssessment({
      text: 'The track is at 92 BPM in C minor with punchy drums.',
      new_tokens: 10,
    }, { format: 'text' });
    expect(assessment.estimates.tempo_bpm).toBeUndefined();
    expect(assessment.estimates.key).toBeUndefined();
    // Числа замаскированы и в тексте: слова остаются, числа — нет.
    expect(assessment.text).not.toMatch(/92 BPM/);
    expect(assessment.text).toMatch(/punchy drums/);
  });

  it('JSON-ответ разбирается в семантику', () => {
    const assessment = normalizeAssessment({
      text: '{"mix_issues":["muddy low end","boomy bass"],"instruments":["kick"],"mood":"dark","strengths":["punchy kick"]}',
    });
    expect(assessment.available).toBe(true);
    expect(assessment.semantic.mix_issues).toEqual(['muddy low end', 'boomy bass']);
    expect(assessment.semantic.instruments).toEqual(['kick']);
    expect(assessment.semantic.mood).toBe('dark');
  });

  it('невалидный JSON — строгая ошибка moss-invalid-json, а не пустая оценка', () => {
    const assessment = normalizeAssessment({ text: 'The mix sounds muddy, I think.' });
    expect(assessment.available).toBe(false);
    expect(assessment.code).toBe('moss-invalid-json');
    expect(assessment.reason).toMatch(/moss-invalid-json/);
    expect(assessment.semantic).toBeNull();
  });

  it('сервис молчит — это «нет данных», а не ноль', async () => {
    const assessment = await assessAudio(
      { channels: [new Float32Array(1000)], sampleRate: 8000 },
      { baseUrl: 'http://127.0.0.1:9', timeoutMs: 500 },
    );
    expect(assessment.available).toBe(false);
    expect(assessment.text).toBe('');
    expect(assessment.estimates).toEqual({});
    expect(assessment.reason).toMatch(/недоступен/);
  });

  it('оценка из файла: путь передаётся сервису', async () => {
    const assessment = await assessAudio({ path: '/tmp/track.wav' }, { baseUrl, format: 'text' });
    expect(assessment.available).toBe(true);
    expect(assessment.role).toBe('unknown');
  });

  it('разница оценок отмечает, что изменилось в словах', () => {
    const reference = normalizeAssessment({
      text: JSON.stringify({ mix_issues: ['muddy low end'], instruments: [], mood: 'dark', strengths: [] }),
    });
    const candidate = normalizeAssessment({
      text: JSON.stringify({ mix_issues: ['harsh highs'], instruments: [], mood: 'dark', strengths: [] }),
    });
    const diff = diffAssessments(reference, candidate);
    expect(diff.issues.fixed).toEqual(['muddy low end']);
    expect(diff.issues.introduced).toEqual(['harsh highs']);
  });
});

describe('подключение оценки к циклу самоулучшения', () => {
  const SAMPLE_RATE = 8000;

  function clicks(times, seconds = 2, sampleRate = SAMPLE_RATE, amplitude = 0.8) {
    const n = Math.round(seconds * sampleRate);
    const out = new Float64Array(n);
    for (const time of times) {
      const start = Math.round(time * sampleRate);
      for (let i = 0; i < 1200 && start + i < n; i += 1) {
        out[start + i] += amplitude * Math.exp(-i / 180) * Math.sin((2 * Math.PI * 1500 * i) / sampleRate);
      }
    }
    return [out];
  }

  function planFixture(bpm = 92) {
    const group = (sample, steps, gain) => ({ sample, steps, gain, lateMs: 0 });
    return {
      meta: { style: 'trap', bpm, key: 'Cmin', schemaVersion: '0.1' },
      structure: {
        sections: [
          { name: 'intro', cycles: 8, energy: 0.4, harmony: 'Cmin' },
          { name: 'verse', cycles: 8, energy: 0.6, harmony: 'Cmin' },
        ],
      },
      parts: {
        roles: {
          kick: {
            activeIn: ['intro', 'verse'],
            pattern: 'bd',
            sound: 's',
            sections: {
              intro: { groups: [group('bd', [0, 8], 0.9)] },
              verse: { groups: [group('bd', [0, 8], 0.95)] },
            },
          },
          bass: {
            activeIn: ['intro', 'verse'],
            pattern: 'c4 ~ c4 ~',
            sound: 'sine',
            gainPattern: '0.8 0.8 ~ ~',
            sections: {
              intro: { pattern: 'c4 ~ c4 ~' },
              verse: { pattern: 'c4 ~ c4 ~' },
            },
          },
        },
      },
      reasoning: 'тестовый двойник',
    };
  }

  const render = async () => {
    const signal = clicks([0, 1.3]);
    return { drums: { channels: signal, sampleRate: SAMPLE_RATE }, mix: { channels: signal, sampleRate: SAMPLE_RATE } };
  };

  const reference = {
    drums: { channels: clicks([0, 1.3]), sampleRate: SAMPLE_RATE },
    mix: { channels: clicks([0, 1.3]), sampleRate: SAMPLE_RATE },
  };

  const measurements = {
    tempo: { bpm: 92, confidence: 0.9, candidates: [] },
    key: { tonic: 'C', mode: 'minor', confidence: 0.7 },
  };

  async function runCycle({ respond, assess }) {
    return refineTwin({
      plan: planFixture(),
      metrics: { overall: 0.5, layers: {} },
      measurements,
      options: {
        iterations: 1,
        respond,
        render,
        reference,
        // Базовый кандидат: без него первая итерация не знает, что звучит.
        baselineAudio: { channels: clicks([0, 1.3]), sampleRate: SAMPLE_RATE },
        ...(assess ? { assess } : {}),
      },
    });
  }

  it('оценка попадает в payload модели вместе с измерениями', async () => {
    let payload = null;
    const respond = async (args) => {
      payload = args.payload;
      return JSON.stringify({ operations: [{ op: 'set_layer_gain', layer: 'drums', value: 0.7 }] });
    };
    const assess = async (audio, { role } = {}) => normalizeAssessment(
      // Модель назвала темп 128 BPM и лад F# minor — а измерения говорят 92.
      // Если бы оценка попадала в разрешённые значения, модель могла бы
      // «подтвердить» правку чужим числом.
      {
        text: JSON.stringify({
          mix_issues: [`${role}: 128 BPM, F# minor, мутный низ`],
          instruments: ['kick'],
          mood: 'dark',
          strengths: [],
        }),
      },
      { role },
    );

    await runCycle({ respond, assess });

    expect(payload).toBeTruthy();
    expect(payload.moss).toBeTruthy();
    expect(payload.moss.reference.available).toBe(true);
    // Оценка помечена как оценка: измерением она не является.
    expect(payload.moss.reference.measured).toBe(false);
    // Числа темпа и тона вырезаны из оценки и замаскированы в тексте
    // (D-176): в payload их нет ни в каком виде.
    expect(payload.moss.candidate.estimates.tempo_bpm).toBeUndefined();
    expect(payload.moss.candidate.estimates.key).toBeUndefined();
    expect(payload.moss.candidate.text).not.toMatch(/128 BPM/);
    expect(payload.moss.candidate.text).toMatch(/темп скрыт/);
    // …и НЕ попадают в разрешённые значения операций: там только измерения.
    expect(payload.allowed_values.bpm.measured).toBe(92);
    expect(payload.allowed_values.bpm.min).toBeLessThan(92);
  });

  it('словесная оценка превращается в подсказку о правке, но не в измерение', async () => {
    let payload = null;
    const respond = async (args) => {
      payload = args.payload;
      return JSON.stringify({ operations: [] });
    };
    const assess = async (audio, { role } = {}) => normalizeAssessment(
      { text: JSON.stringify({ mix_issues: ['muddy low end', 'boomy bass'], instruments: [], mood: 'dark', strengths: [] }) },
      { role },
    );

    await runCycle({ respond, assess });

    expect(payload.moss.hints).toBeTruthy();
    const hint = payload.moss.hints.find((item) => item.issue === 'boomy-low');
    expect(hint).toBeTruthy();
    expect(hint.layer).toBe('bass');
    expect(hint.filter).toBe('hpf');
    // Подсказка — словесная оценка, а не измерение.
    expect(hint.measured).toBeUndefined();
    expect(hint.note).toMatch(/измерени/);
  });

  it('без оценки блока moss в payload нет — цикл работает как раньше', async () => {
    let payload = null;
    const respond = async (args) => {
      payload = args.payload;
      return JSON.stringify({ operations: [] });
    };
    await runCycle({ respond });
    expect(payload.moss).toBeUndefined();
  });

  it('сервис оценки недоступен: цикл продолжает работать, в честности — «нет данных»', async () => {
    const respond = async () => JSON.stringify({ operations: [{ op: 'set_layer_gain', layer: 'drums', value: 0.7 }] });
    const assess = async () => ({
      available: false,
      role: 'candidate',
      text: '',
      estimates: {},
      metrics: {},
      note: 'нет данных',
      reason: 'сервис недоступен',
    });

    const result = await runCycle({ respond, assess });

    expect(result.iterations.length).toBeGreaterThanOrEqual(2);
    expect(result.iterations[1].status).toBe('ok');
    expect(result.iterations[1].honesty.caveats.join(' ')).toMatch(/MOSS/);
    expect(result.iterations[1].assessment.available).toBe(false);
  });
});
