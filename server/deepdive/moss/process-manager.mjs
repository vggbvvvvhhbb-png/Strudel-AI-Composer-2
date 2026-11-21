// Менеджер процесса локального сервиса MOSS-Audio: Node вместо PowerShell.
//
// ЗАЧЕМ ЭТОТ ФАЙЛ. Сервис — это Python-процесс с моделью в VRAM на
// машине владельца (D-097). Управлять им из PowerShell оказалось хрупко:
//   • кодировка: Windows передаёт аргументы командной строки в кодировке
//     консоли, и Python получал путь с кириллицей в cp1251 («can't open
//     file 'F:\Р“Р•Р...'») — D-175;
//   • состояние процесса живёт в двух местах: скрипт и «случайный»
//     python.exe в списке процессов, а кто и с какой квантизацией поднят —
//     приходилось угадывать;
//   • ошибки терялись в перенаправленных логах: нельзя было отличить
//     «сервис не поднялся» от «поднялся не тот».
//
// ЗДЕСЬ ПРАВИЛО ПРОСТОЕ. Управление процессом — это Node: spawn с
// явным UTF-8 в окружении, копирование исходника на ASCII-путь (чтобы
// кириллица в пути проекта не дошла до Python вообще), логи в файлы,
// готовность — по /health, и никаких «должно сработать».
//
// ГРАНИЦА. Сервис слушает только 127.0.0.1 и не имеет авторизации:
// доступ извне закрыт границей машины. Менеджер не меняет это.

import { spawn } from 'node:child_process';
import { copyFile, mkdir, open, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MossError, MOSS_ERROR_CODES, mossHealth, mossShutdown } from './client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

/** Конфигурация сервиса. Всё переопределяется переменными окружения. */
export const MOSS_SERVICE_CONFIG = {
  // Python из venv владельца: там torch, transformers и bitsandbytes.
  python: process.env.MOSS_PYTHON || 'D:\\AI-Models\\moss-audio-4b\\venv\\Scripts\\python.exe',
  // Каталог, куда копируется исходник сервиса. ASCII-путь обязателен:
  // путь проекта содержит кириллицу (см. шапку модуля).
  runDir: process.env.MOSS_RUN_DIR || 'D:\\AI-Models\\moss-audio-4b',
  source: process.env.MOSS_SERVICE_SRC || path.join(repoRoot, 'local/moss/moss_service.py'),
  port: Number(process.env.MOSS_PORT || 8011),
  host: process.env.MOSS_HOST || '127.0.0.1',
  quant: process.env.MOSS_QUANT || '4bit',
  // Порог VRAM, выше которого сервис перезапускается: после длинной
  // сессии фрагментация съедает память, и модель начинает падать.
  vramLimitMb: Number(process.env.MOSS_VRAM_LIMIT_MB || 7500),
  // Сколько ждём готовности модели после старта (замер: 20–30 с).
  readyTimeoutMs: Number(process.env.MOSS_READY_TIMEOUT_MS || 180000),
};

function baseUrl(config) {
  return process.env.MOSS_URL || `http://${config.host}:${config.port}`;
}

/** Путь, по которому реально запускается сервис (ASCII-копия). */
export function serviceScriptPath(config = MOSS_SERVICE_CONFIG) {
  return path.join(config.runDir, 'moss_service_run.py');
}

/** Куда пишутся логи сервиса. */
export function serviceLogPaths(config = MOSS_SERVICE_CONFIG) {
  return {
    out: path.join(config.runDir, `service-${config.quant}.log`),
    err: path.join(config.runDir, `service-${config.quant}.err.log`),
  };
}

/**
 * Копирование исходника сервиса на ASCII-путь.
 *
 * ЗАЧЕМ КОПИЯ, А НЕ ЗАПУСК ИЗ РЕПОЗИТОРИЯ. Путь проекта содержит
 * кириллицу («F:\ГЕНЕРАЦИЯ ФОТОК\…»). Даже при UTF-8 в окружении
 * Windows сначала передаёт аргументы через кодовую страницу консоли.
 * Копия в D:\ убирает кириллицу из уравнения целиком; исходник при этом
 * остаётся в репозитории и версионируется.
 */
export async function deployServiceSource(config = MOSS_SERVICE_CONFIG) {
  if (!existsSync(config.source)) {
    throw new MossError(`Исходник сервиса не найден: ${config.source}`, { stage: 'deploy' });
  }
  await mkdir(config.runDir, { recursive: true });
  const target = serviceScriptPath(config);
  await copyFile(config.source, target);
  return target;
}

/** Хвост лога сервиса — чтобы причина отказа была в отчёте, а не в памяти. */
export async function readServiceLog(config = MOSS_SERVICE_CONFIG, lines = 40) {
  const paths = serviceLogPaths(config);
  const out = [];
  for (const file of [paths.err, paths.out]) {
    try {
      const raw = await readFile(file, 'utf8');
      const tail = raw.split(/\r?\n/).filter(Boolean).slice(-lines);
      out.push(`--- ${path.basename(file)} ---\n${tail.join('\n')}`);
    } catch {
      // лога нет — это не ошибка, а «сервис ещё ничего не писал»
    }
  }
  return out.join('\n');
}

/**
 * Состояние сервиса. Никогда не бросает: «сервис не отвечает» — это
 * результат, а не исключение (так его видит и маршрут, и менеджер).
 *
 * ЗАЧЕМ МЕРЖ С КОНФИГУРАЦИЕЙ. Вызывающий может передать частичные опции
 * (`{quant, port}` из CLI) — раньше они заменяли конфигурацию целиком, и
 * `host` пропадал: URL собирался как `http://undefined:8011`, и `status`
 * отвечал «ENOTFOUND undefined» вместо честного «сервис не отвечает».
 */
export async function mossServiceStatus(options = {}) {
  const config = { ...MOSS_SERVICE_CONFIG, ...options };
  try {
    const health = await mossHealth({ baseUrl: baseUrl(config) });
    return { ready: health.status === 'ready', health };
  } catch (err) {
    return { ready: false, health: null, reason: err?.message || String(err), code: err?.code ?? null };
  }
}

/**
 * Аргументы запуска сервиса.
 *
 * ЗАЧЕМ ОТДЕЛЬНАЯ ФУНКЦИЯ. Это контракт, который легко сломать
 * незаметно (забыли --quant, поменяли порт), поэтому он проверяется
 * тестом, а не «на глаз в коде».
 */
export function serviceSpawnArgs(config = MOSS_SERVICE_CONFIG) {
  return [
    serviceScriptPath(config),
    '--port', String(config.port),
    '--host', config.host,
    '--quant', config.quant,
  ];
}

/**
 * Окружение процесса сервиса.
 *
 * PYTHONIOENCODING=utf-8 и PYTHONUTF8=1 — чтобы stdout сервиса и пути в
 * сообщениях читались как UTF-8 (D-175: путь с кириллицей приходил в
 * cp1251). PYTHONUNBUFFERED=1 — чтобы лог не жил в буфере и не потерялся
 * при падении.
 */
export function serviceEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONUNBUFFERED: '1',
  };
}

/**
 * Запуск сервиса: копия исходника → spawn → ожидание готовности.
 *
 * @param {object} [options] {quant, port, readyTimeoutMs}
 * @returns {Promise<{pid:number, health:object, script:string}>}
 */
export async function startMossService(options = {}) {
  const config = { ...MOSS_SERVICE_CONFIG, ...options };
  const script = await deployServiceSource(config);
  if (!existsSync(config.python)) {
    throw new MossError(`Python сервиса не найден: ${config.python}`, { stage: 'start' });
  }

  const logs = serviceLogPaths(config);
  await mkdir(config.runDir, { recursive: true });
  const outFd = await open(logs.out, 'a');
  const errFd = await open(logs.err, 'a');

  // Окружение: PYTHONIOENCODING/PYTHONUTF8 гарантируют, что и stdout
  // сервиса, и пути в сообщениях читаются как UTF-8. PYTHONUNBUFFERED —
  // чтобы лог не копился в буфере и потерялся при падении.
  const child = spawn(config.python, serviceSpawnArgs(config), {
    cwd: config.runDir,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd.fd, errFd.fd],
    env: serviceEnv(),
  });
  child.unref();
  await outFd.close();
  await errFd.close();

  const ready = await waitForReady(config);
  if (!ready.ready) {
    const log = await readServiceLog(config);
    throw new MossError(
      `Сервис MOSS не поднялся за ${Math.round(config.readyTimeoutMs / 1000)} с: ${ready.reason || 'нет данных'}`,
      { stage: 'start', code: MOSS_ERROR_CODES.unavailable, detail: log.slice(0, 2000) },
    );
  }
  // Квантизация обязана совпасть с запрошенной: иначе на порту отвечает
  // чужой процесс, и мы бы записали это в отчёт как замер.
  if (ready.health?.quant && ready.health.quant !== config.quant) {
    throw new MossError(
      `На порту ${config.port} живой сервис с квантизацией ${ready.health.quant}, а запрошена ${config.quant}`,
      { stage: 'start', code: MOSS_ERROR_CODES.unavailable },
    );
  }
  return { pid: child.pid, health: ready.health, script };
}

/** Ожидание готовности: модель грузится, поэтому это не мгновенно. */
export async function waitForReady(config = MOSS_SERVICE_CONFIG) {
  const deadline = Date.now() + config.readyTimeoutMs;
  let lastReason = null;
  while (Date.now() < deadline) {
    const status = await mossServiceStatus(config);
    if (status.ready) return status;
    lastReason = status.reason;
    await delay(2000);
  }
  return { ready: false, reason: lastReason || 'сервис не ответил' };
}

/** Остановка сервиса: сначала штатное завершение, потом добиваем процесс. */
export async function stopMossService(options = {}) {
  const config = { ...MOSS_SERVICE_CONFIG, ...options };
  let stopped = false;
  try {
    await mossShutdown({ baseUrl: baseUrl(config) });
    stopped = true;
  } catch {
    stopped = false;
  }
  // Дать процессу дописать лог и выйти.
  for (let i = 0; i < 15; i += 1) {
    const status = await mossServiceStatus(config);
    if (!status.ready) break;
    await delay(1000);
  }
  // Если порт всё ещё отвечает — процесс не ушёл: это надо чистить, иначе
  // следующий старт упрётся в «порт занят».
  const still = await mossServiceStatus(config);
  if (still.ready) {
    throw new MossError(
      `Сервис MOSS на порту ${config.port} не остановился после /shutdown`,
      { stage: 'stop', code: MOSS_ERROR_CODES.unavailable },
    );
  }
  return { stopped };
}

/** Перезапуск: стоп → старт. */
export async function restartMossService(options = {}) {
  await stopMossService(options).catch(() => {});
  return startMossService(options);
}

/**
 * Сторож перед запросом: сервис должен быть готов, а VRAM — не выше
 * потолка.
 *
 * ЗАЧЕМ VRAM-ПОТОЛОК. Модель живёт в VRAM, а длинная сессия (сотни
 * запросов) фрагментирует память: `torch.cuda.max_memory_allocated`
 * растёт, и рано или поздно модель падает с OOM. Дешевле поймать это
 * заранее по цифре в /health и перезапустить процесс, чем ловить
 * исключение в середине цикла рефайна.
 *
 * @param {object} [options] {vramLimitMb, quant, port, autoStart}
 */
export async function ensureMossService(options = {}) {
  const config = { ...MOSS_SERVICE_CONFIG, ...options };
  const limit = Number(options.vramLimitMb ?? config.vramLimitMb);
  let status = await mossServiceStatus(config);

  if (!status.ready) {
    if (options.autoStart === false) {
      return { ready: false, restarted: false, reason: status.reason || 'сервис не отвечает' };
    }
    await startMossService({ ...config, readyTimeoutMs: config.readyTimeoutMs });
    status = await mossServiceStatus(config);
    return { ready: status.ready, restarted: true, reason: 'сервис был поднят', health: status.health };
  }

  const vram = Number(status.health?.vram_alloc_mb);
  if (Number.isFinite(vram) && vram > limit) {
    // VRAM выше потолка — перезапускаем до следующего запроса.
    if (options.autoStart === false) {
      return {
        ready: true,
        restarted: false,
        vram_exceeded: true,
        vram_alloc_mb: vram,
        limit_mb: limit,
        reason: `VRAM ${vram} МБ выше потолка ${limit} МБ`,
      };
    }
    await restartMossService(config);
    const after = await mossServiceStatus(config);
    return {
      ready: after.ready,
      restarted: true,
      vram_exceeded: true,
      vram_alloc_mb: vram,
      limit_mb: limit,
      reason: `VRAM ${vram} МБ выше потолка ${limit} МБ — сервис перезапущен`,
      health: after.health,
    };
  }

  return { ready: true, restarted: false, vram_alloc_mb: vram, limit_mb: limit, health: status.health };
}

/** Удаление копии сервиса (чистка рабочего каталога). */
export async function removeDeployedSource(config = MOSS_SERVICE_CONFIG) {
  const target = serviceScriptPath(config);
  if (existsSync(target)) await rm(target, { force: true });
  return target;
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

export default {
  MOSS_SERVICE_CONFIG,
  serviceScriptPath,
  serviceLogPaths,
  deployServiceSource,
  readServiceLog,
  mossServiceStatus,
  startMossService,
  stopMossService,
  restartMossService,
  ensureMossService,
  removeDeployedSource,
};
