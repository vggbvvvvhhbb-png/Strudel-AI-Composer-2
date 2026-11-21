// Управление сервисом MOSS-Audio из Node: status | start | stop | restart | ensure | logs.
//
// ЗАЧЕМ. Раньше сервис поднимался PowerShell-скриптом (local/moss/
// moss_service_ctl.ps1). Он работал, но управлять им из Node нельзя было:
// цикл рефайна не мог ни проверить состояние, ни перезапустить сервис при
// нехватке VRAM. Теперь управление живёт в Node (server/deepdive/moss/
// process-manager.mjs), а этот файл — тонкая обёртка для владельца.
//
// ПРИМЕРЫ.
//   node scripts/moss-service.mjs status
//   node scripts/moss-service.mjs start --quant 4bit
//   node scripts/moss-service.mjs ensure        // поднять, если не отвечает
//   node scripts/moss-service.mjs logs

import {
  MOSS_SERVICE_CONFIG,
  ensureMossService,
  mossServiceStatus,
  readServiceLog,
  restartMossService,
  startMossService,
  stopMossService,
} from '../server/deepdive/moss/process-manager.mjs';

const args = process.argv.slice(2);
const command = args.find((value) => !value.startsWith('--')) || 'status';
const quant = (() => {
  const index = args.indexOf('--quant');
  return index >= 0 ? args[index + 1] : MOSS_SERVICE_CONFIG.quant;
})();
const port = (() => {
  const index = args.indexOf('--port');
  return index >= 0 ? Number(args[index + 1]) : MOSS_SERVICE_CONFIG.port;
})();

const options = { quant, port };

function print(payload) {
  console.log(JSON.stringify(payload, null, 2));
}

async function main() {
  switch (command) {
    case 'status': {
      const status = await mossServiceStatus(options);
      print(status.ready ? { ready: true, ...status.health } : { ready: false, reason: status.reason });
      break;
    }
    case 'start': {
      const result = await startMossService(options);
      print({ started: true, pid: result.pid, script: result.script, health: result.health });
      break;
    }
    case 'stop': {
      const result = await stopMossService(options);
      print({ stopped: result.stopped });
      break;
    }
    case 'restart': {
      const result = await restartMossService(options);
      print({ restarted: true, pid: result.pid, health: result.health });
      break;
    }
    case 'ensure': {
      const result = await ensureMossService(options);
      print(result);
      break;
    }
    case 'logs': {
      console.log(await readServiceLog(options));
      break;
    }
    default:
      console.error(`Неизвестная команда: ${command}. Доступно: status | start | stop | restart | ensure | logs`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(`[moss] ${err?.message || err}`);
  if (err?.detail) console.error(String(err.detail).slice(0, 2000));
  process.exitCode = 1;
});
