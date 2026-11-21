// Стенд точности MOSS: правила дефектов, подсчёт попаданий и отказ цикла
// рефайна на флаге assess.
//
// ЗАЧЕМ ТЕСТЫ. Числа из стенда — основание для решения (D-178: точность
// вердиктов MOSS 40 % строгих → оценка отключена от цикла). Значит, сам
// стенд должен быть проверяемым:
//
//   1. Каждый дефект ИЗМЕРИМ: после правки целевая полоса растёт сильнее
//      остальных. Дефект, который не измерился, — брак тест-кейса.
//   2. Подсчёт попаданий честный: «попало» — только когда модель назвала
//      именно эту проблему; «широко» — жалоба на ту же область; «новое» —
//      жалобы нет на чистом контроле.
//   3. Флаг assess: true в /api/deepdive/refine отклоняется с честным кодом:
//      молча игнорировать удалённый флаг нельзя.

import { describe, it, expect } from 'vitest';
import express from 'express';
import http from 'node:http';
import { once } from 'node:events';

import {
  DEFECT_CATALOG,
  COMPLAINT_REGIONS,
  judgeIssues,
  measureDefect,
  clippingRatio,
} from '../../scripts/moss-defects.mjs';

const SR = 48000;

/** Простой тестовый сигнал: сумма синусов с широким спектром. */
function testSignal(seconds = 2) {
  const length = Math.round(SR * seconds);
  const out = new Float64Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / SR;
    out[i] = 0.4 * Math.sin(2 * Math.PI * 55 * t)
      + 0.25 * Math.sin(2 * Math.PI * 220 * t)
      + 0.15 * Math.sin(2 * Math.PI * 3000 * t);
  }
  return [out, Float64Array.from(out)];
}

describe('дефекты стенда: измеримость', () => {
  it('каждый дефект каталога измерим на тестовом сигнале', () => {
    const base = testSignal();
    for (const defect of DEFECT_CATALOG) {
      const variant = defect.apply(base, SR);
      const measured = measureDefect(base, variant, SR, defect);
      expect(
        measured.measured,
        `${defect.id}: ${measured.reason ?? 'не измерен'}`,
      ).toBe(true);
    }
  });

  it('низ-бум поднимает полосу sub сильнее остальных', () => {
    const base = testSignal();
    const defect = DEFECT_CATALOG.find((item) => item.id === 'boomy-bass');
    const variant = defect.apply(base, SR);
    const measured = measureDefect(base, variant, SR, defect);
    expect(measured.band_delta_db.sub).toBeGreaterThan(3);
    // Селективность: целевая полоса растёт сильнее прочих.
    expect(measured.detail.selectivity_db).toBeGreaterThan(0.5);
  });

  it('моно-дефект измеряется числом каналов', () => {
    const base = testSignal();
    const defect = DEFECT_CATALOG.find((item) => item.id === 'no-width');
    const variant = defect.apply(base, SR);
    expect(variant.length).toBe(1);
    expect(base.length).toBe(2);
    const measured = measureDefect(base, variant, SR, defect);
    expect(measured.measured).toBe(true);
    expect(measured.detail.base_channels).toBe(2);
    expect(measured.detail.variant_channels).toBe(1);
  });

  it('перегруз измеряется долей срезанных сэмплов', () => {
    const base = testSignal();
    const defect = DEFECT_CATALOG.find((item) => item.id === 'clipping');
    const variant = defect.apply(base, SR);
    expect(clippingRatio(variant)).toBeGreaterThan(0.001);
    const measured = measureDefect(base, variant, SR, defect);
    expect(measured.measured).toBe(true);
  });
});

describe('подсчёт попаданий', () => {
  const defect = DEFECT_CATALOG.find((item) => item.id === 'boomy-bass');

  it('точное попадание: модель назвала именно «boomy bass»', () => {
    const verdict = judgeIssues(['boomy bass in the low end'], defect);
    expect(verdict.strict).toBe(true);
    expect(verdict.broad).toBe(true);
  });

  it('жалоба на другую область — не попадание', () => {
    const verdict = judgeIssues(['harsh highs'], defect);
    expect(verdict.strict).toBe(false);
    expect(verdict.broad).toBe(false);
  });

  it('жалоба на ту же область, но другая формулировка — широкое попадание, не строгое', () => {
    const verdict = judgeIssues(['the low end is muddy'], defect);
    expect(verdict.strict).toBe(false);
    expect(verdict.broad).toBe(true);
  });

  it('новизна: жалоба, которой не было на контроле', () => {
    const control = new Set(['muddy low-mid']);
    const fresh = judgeIssues(['boomy bass'], defect, control);
    expect(fresh.strict).toBe(true);
    expect(fresh.novel).toBe(true);
    const repeated = judgeIssues(['muddy low-mid'], defect, control);
    expect(repeated.strict).toBe(false);
    expect(repeated.novel).toBe(false);
  });

  it('наборы жалоб по областям не пересекаются лишним', () => {
    expect(COMPLAINT_REGIONS.low.test('boomy bass')).toBe(true);
    expect(COMPLAINT_REGIONS.high.test('boomy bass')).toBe(false);
    expect(COMPLAINT_REGIONS.width.test('narrow stereo image')).toBe(true);
    expect(COMPLAINT_REGIONS.clipping.test('clipping in the master')).toBe(true);
  });
});

describe('флаг assess удалён из цикла рефайна (D-178)', () => {
  it('POST /api/deepdive/refine с assess: true → 400 с честным кодом', async () => {
    const { default: router } = await import('../../server/routes/deepdive.js');
    const app = express();
    app.use(express.json());
    app.use(router);
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();

    const response = await fetch(`http://127.0.0.1:${port}/api/deepdive/refine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assess: true }),
    });
    const body = await response.json();
    server.close();

    expect(response.status).toBe(400);
    expect(body.code).toBe('moss-assessment-removed');
    expect(body.measured).toContain('ground-truth.json');
  });
});
