// Менеджер процесса MOSS-Audio: контракт запуска, копия на ASCII-путь,
// состояние сервиса и VRAM-сторож.
//
// ЧТО ТУТ ПРОВЕРЯЕТСЯ.
//   1. Сервис запускается с UTF-8 в окружении и правильными аргументами
//      (D-175: путь с кириллицей приходил в cp1251).
//   2. Исходник сервиса копируется на ASCII-путь: кириллица в пути
//      проекта не должна доходить до Python вообще.
//   3. VRAM выше потолка — это сигнал к перезапуску, а не «работаем дальше».
//   4. Мёртвый сервис — это результат («не отвечает»), а не исключение.
//
// Сеть не вызывается: сервис MOSS подменён локальным http-сервером.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MOSS_SERVICE_CONFIG,
  deployServiceSource,
  ensureMossService,
  mossServiceStatus,
  serviceEnv,
  serviceLogPaths,
  serviceScriptPath,
  serviceSpawnArgs,
} from '../../server/deepdive/moss/process-manager.mjs';

let server;
let baseUrl;
let healthPayload;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const route = req.url.split('?')[0];
    if (route === '/health') {
      const body = JSON.stringify(healthPayload);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  delete process.env.MOSS_URL;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  // Подменяем адрес живого сервиса: клиент и менеджер ходят в MOSS_URL.
  process.env.MOSS_URL = baseUrl;
  healthPayload = {
    status: 'ready',
    model: 'OpenMOSS-Team/MOSS-Audio-4B-Instruct (local, 4bit)',
    quant: '4bit',
    device: 'NVIDIA GeForce RTX 2060 SUPER',
    vram_alloc_mb: 3703.5,
    vram_total_mb: 8191.7,
    vram_peak_mb: 4200.1,
    requests: 7,
    errors: 0,
    last_error: null,
    last_request_at: 1795200000.0,
    last_request_ok: true,
    pending: 0,
  };
});

afterEach(() => {
  process.env.MOSS_URL = baseUrl;
});

describe('контракт запуска сервиса MOSS', () => {
  it('аргументы запуска: порт, хост и квантизация — явные', () => {
    const config = { ...MOSS_SERVICE_CONFIG, port: 8011, host: '127.0.0.1', quant: '4bit' };
    const args = serviceSpawnArgs(config);
    expect(args[0]).toBe(serviceScriptPath(config));
    expect(args).toContain('--port');
    expect(args[args.indexOf('--port') + 1]).toBe('8011');
    expect(args[args.indexOf('--host') + 1]).toBe('127.0.0.1');
    expect(args[args.indexOf('--quant') + 1]).toBe('4bit');
  });

  it('окружение процесса: UTF-8 гарантирован (D-175, кириллица в путях)', () => {
    const env = serviceEnv({ PATH: 'x' });
    expect(env.PYTHONIOENCODING).toBe('utf-8');
    expect(env.PYTHONUTF8).toBe('1');
    expect(env.PYTHONUNBUFFERED).toBe('1');
  });

  it('исходник сервиса копируется на ASCII-путь', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'moss-pm-'));
    const source = path.join(dir, 'moss_service.py');
    await writeFile(source, '# fake service\n', 'utf8');
    const runDir = path.join(dir, 'run');
    await mkdir(runDir, { recursive: true });

    const config = { ...MOSS_SERVICE_CONFIG, source, runDir };
    const target = await deployServiceSource(config);

    expect(target).toBe(path.join(runDir, 'moss_service_run.py'));
    expect(existsSync(target)).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('# fake service\n');
    // ASCII-путь: в нём нет кириллицы (D-175).
    expect(/[^\x00-\x7F]/.test(target)).toBe(false);
  });

  it('логи сервиса пишутся в каталог запуска', () => {
    const config = { ...MOSS_SERVICE_CONFIG, runDir: 'D:\\AI-Models\\moss-audio-4b', quant: '8bit' };
    const logs = serviceLogPaths(config);
    expect(logs.out).toContain('service-8bit.log');
    expect(logs.err).toContain('service-8bit.err.log');
  });
});

describe('состояние сервиса и VRAM-сторож', () => {
  it('готовый сервис читается, VRAM виден', async () => {
    const status = await mossServiceStatus({ ...MOSS_SERVICE_CONFIG });
    expect(status.ready).toBe(true);
    expect(status.health.vram_alloc_mb).toBe(3703.5);
    expect(status.health.vram_peak_mb).toBe(4200.1);
    // Heartbeat: «процесс жив» и «процесс отвечает» — разные вещи.
    expect(status.health.last_request_at).toBe(1795200000.0);
    expect(status.health.pending).toBe(0);
  });

  it('VRAM выше потолка — сигнал к перезапуску, а не «работаем дальше»', async () => {
    healthPayload.vram_alloc_mb = 7800;
    const guard = await ensureMossService({ ...MOSS_SERVICE_CONFIG, autoStart: false, vramLimitMb: 7500 });
    expect(guard.vram_exceeded).toBe(true);
    expect(guard.vram_alloc_mb).toBe(7800);
    expect(guard.limit_mb).toBe(7500);
    expect(guard.reason).toMatch(/VRAM 7800 МБ выше потолка 7500 МБ/);
  });

  it('VRAM в норме — перезапуска не требуется', async () => {
    const guard = await ensureMossService({ ...MOSS_SERVICE_CONFIG, autoStart: false, vramLimitMb: 7500 });
    expect(guard.ready).toBe(true);
    expect(guard.restarted).toBe(false);
    expect(guard.vram_exceeded).toBeFalsy();
  });

  it('мёртвый сервис — это результат, а не исключение', async () => {
    // Без MOSS_URL менеджер идёт на порт из конфигурации — берём заведомо
    // свободный порт 9 (discard), чтобы никто не отвечал.
    delete process.env.MOSS_URL;
    const status = await mossServiceStatus({ ...MOSS_SERVICE_CONFIG, host: '127.0.0.1', port: 9 });
    expect(status.ready).toBe(false);
    expect(status.reason).toBeTruthy();
  });

  it('частичные опции не теряют хост: URL не собирается из undefined', async () => {
    // Регресс: CLI зовёт status с {quant, port}. Раньше опции заменяли
    // конфигурацию целиком, host пропадал, и ответ был «ENOTFOUND undefined»
    // вместо честного «сервис не отвечает».
    delete process.env.MOSS_URL;
    const status = await mossServiceStatus({ quant: '4bit', port: 9 });
    expect(status.ready).toBe(false);
    expect(status.reason).toBeTruthy();
    expect(status.reason).not.toMatch(/undefined/);
  });
});
