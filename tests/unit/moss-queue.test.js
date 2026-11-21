// Очередь запросов к сервису MOSS.
//
// ЗАЧЕМ ЭТОТ ФАЙЛ. Сервис — один Python-процесс с моделью в VRAM. Два
// параллельных запроса приводят к двум бедам:
//   • два запроса на запуск → два инстанса Python → две копии модели в
//     8 ГБ VRAM → OOM;
//   • разбор сериализуется внутри Python под LOCK, и второй запрос упирается
//     в таймаут клиента (120 с), хотя он даже не начинал работу.
//
// Проверяем ровно это: сериализация, собственный бюджет ожидания, честный
// код moss-queue-timeout и наблюдаемость.

import { describe, it, expect, beforeEach } from 'vitest';

import {
  MOSS_QUEUE_CONFIG,
  mossQueueStats,
  resetMossQueue,
  runMossQueued,
} from '../../server/deepdive/moss/process-manager.mjs';
import { MOSS_ERROR_CODES } from '../../server/deepdive/moss/client.js';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

beforeEach(() => {
  resetMossQueue();
  MOSS_QUEUE_CONFIG.maxQueueSize = 8;
  MOSS_QUEUE_CONFIG.queueTimeoutMs = 30000;
});

describe('очередь MOSS', () => {
  it('вторая задача ждёт первой: параллельный разбор не запускается', async () => {
    const order = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

    const first = runMossQueued(async () => {
      order.push('first:start');
      await firstGate;
      order.push('first:end');
      return 'first';
    }, { label: 'first' });

    // Даём первой задаче гарантированно взять слот.
    await delay(10);
    const second = runMossQueued(async () => {
      order.push('second:start');
      return 'second';
    }, { label: 'second' });

    await delay(30);
    expect(order).toEqual(['first:start']);   // вторая ещё не началась
    expect(mossQueueStats().waiting).toBe(1);

    releaseFirst();
    expect(await first).toBe('first');
    expect(await second).toBe('second');
    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
  });

  it('не дождался очереди — честный код moss-queue-timeout, а не таймаут разбора', async () => {
    const gate = new Promise((resolve) => { setTimeout(resolve, 200); });
    const first = runMossQueued(() => gate, { label: 'first' });
    await delay(10);

    const second = runMossQueued(() => 'never', { label: 'second', timeoutMs: 50 });
    await expect(second).rejects.toMatchObject({
      code: MOSS_ERROR_CODES.queueTimeout,
    });
    await expect(second).rejects.toThrow(/очередь MOSS/i);

    await first;
    const stats = mossQueueStats();
    expect(stats.timed_out).toBe(1);
    expect(stats.waiting).toBe(0);
  });

  it('переполнение очереди — отказ сразу, а не бесконечное ожидание', async () => {
    MOSS_QUEUE_CONFIG.maxQueueSize = 1;
    const gate = new Promise((resolve) => { setTimeout(resolve, 150); });
    const first = runMossQueued(() => gate, { label: 'first' });
    await delay(10);
    const second = runMossQueued(() => 'x', { label: 'second' });
    await delay(10);
    const third = runMossQueued(() => 'y', { label: 'third' });

    await expect(third).rejects.toMatchObject({ code: MOSS_ERROR_CODES.queueTimeout });
    expect(mossQueueStats().overflowed).toBe(1);

    await first;
    await second;
  });

  it('ошибка задачи не роняет очередь: следующая задача всё равно выполняется', async () => {
    const failed = runMossQueued(() => { throw new Error('boom'); }, { label: 'bad' });
    await expect(failed).rejects.toThrow('boom');
    const next = await runMossQueued(() => 'ok', { label: 'next' });
    expect(next).toBe('ok');
    const stats = mossQueueStats();
    expect(stats.failed).toBe(1);
    expect(stats.completed).toBe(1);
    expect(stats.running).toBe(false);
  });

  it('состояние очереди наблюдаемо: ждущие, таймауты, переполнения', async () => {
    expect(mossQueueStats()).toMatchObject({
      running: false,
      waiting: 0,
      timed_out: 0,
      overflowed: 0,
      queue_timeout_ms: 30000,
    });
    await runMossQueued(() => 'x', { label: 'one' });
    expect(mossQueueStats().completed).toBe(1);
    expect(mossQueueStats().last_wait_ms).toBeGreaterThanOrEqual(0);
  });
});
