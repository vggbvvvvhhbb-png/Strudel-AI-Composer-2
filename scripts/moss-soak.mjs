// Прогон под нагрузкой: 100 последовательных вызовов /api/moss/analyze.
//
// ЗАЧЕМ. Сервис MOSS живёт на машине владельца и держит модель в VRAM.
// Вопросы, на которые нужен ответ числами, а не ощущением:
//   • держит ли сервис VRAM на длинной сессии (фрагментация, рост
//     пикового потребления);
//   • сколько стоит один вызов по времени;
//   • бывают ли «молчаливые» сбои: ответ без валидного JSON, пустая
//     оценка, таймаут;
//   • проходит ли кириллица в пути (D-175) — на Windows это отдельный
//     класс отказов.
//
// ЧТО МЕРЯЕТСЯ. Каждый вызов: время по стенке, код ответа, наличие
// валидного разбора (assessment.available и semantic), код ошибки. VRAM
// снимается по /api/moss/health до, в середине и после прогона.
//
// ПРИМЕР.
//   node scripts/moss-soak.mjs --calls 100 --out docs/evidence/moss/soak.json
//   node scripts/moss-soak.mjs --calls 5 --api http://127.0.0.1:3001

import { mkdir, writeFile } from 'node:fs/promises';
import { copyFile, mkdir as mkDir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

function parseArgs(argv) {
  const args = {
    calls: 100,
    api: process.env.MOSS_API_URL || `http://127.0.0.1:${process.env.PORT || 3001}`,
    out: null,
    label: 'soak',
    healthEvery: 10,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--calls') args.calls = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--api') args.api = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--label') args.label = argv[++i];
    else if (arg === '--health-every') args.healthEvery = Math.max(1, Number(argv[++i]) || 10);
  }
  return args;
}

/** Каталог, из которого маршрут разрешает брать файлы (тот же, что в routes/moss.js). */
function workspaceDir() {
  return process.env.DD_WORKSPACE_DIR || path.join(os.tmpdir(), 'strudel-deepdive');
}

async function httpJson(url, options = {}) {
  const started = Date.now();
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  return { status: response.status, body, wall_ms: Date.now() - started };
}

async function health(api) {
  try {
    const { body } = await httpJson(`${api}/api/moss/health`);
    return {
      available: Boolean(body?.available),
      status: body?.status ?? null,
      vram_alloc_mb: body?.vram_alloc_mb ?? null,
      vram_free_mb: body?.vram_free_mb ?? null,
      vram_total_mb: body?.vram_total_mb ?? null,
      vram_peak_mb: body?.vram_peak_mb ?? null,
      requests: body?.requests ?? null,
      errors: body?.errors ?? null,
      pending: body?.pending ?? null,
      last_request_ok: body?.last_request_ok ?? null,
    };
  } catch (err) {
    return { available: false, reason: err?.message || String(err) };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // Кириллица в пути — отдельный класс отказа на Windows (D-175).
  // Файл кладём в разрешённый рабочий каталог с русским именем.
  const workspace = workspaceDir();
  await mkDir(workspace, { recursive: true });
  const cyrillicName = 'разбор трека — тест.wav';
  const cyrillicPath = path.join(workspace, cyrillicName);
  await copyFile(path.join(projectRoot, 'tests/fixtures/audio/bass-line-92bpm.wav'), cyrillicPath);

  const targets = [
    { id: 'demo', body: { demo: true } },
    { id: 'fixture-bass-92', body: { path: path.join(projectRoot, 'tests/fixtures/audio/bass-line-92bpm.wav') } },
    { id: 'cyrillic-path', body: { path: cyrillicPath } },
  ];

  const before = await health(args.api);
  console.log(`Сервис до прогона: ${JSON.stringify(before)}`);
  if (!before.available) {
    console.error('Сервис MOSS недоступен — прогон не имеет смысла.');
    process.exitCode = 1;
    return;
  }

  const rows = [];
  const startedAt = Date.now();
  for (let i = 1; i <= args.calls; i += 1) {
    const target = targets[(i - 1) % targets.length];
    const payload = JSON.stringify(target.body);
    // eslint-disable-next-line no-await-in-loop
    const result = await httpJson(`${args.api}/api/moss/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    const assessment = result.body?.assessment ?? null;
    const row = {
      n: i,
      target: target.id,
      status: result.status,
      wall_ms: result.wall_ms,
      available: Boolean(assessment?.available),
      semantic: Boolean(assessment?.semantic),
      mix_issues: Array.isArray(assessment?.semantic?.mix_issues) ? assessment.semantic.mix_issues.length : null,
      // Числа темпа и тона в оценке быть не должно (D-176).
      leaked_tempo: assessment?.estimates?.tempo_bpm ?? null,
      leaked_key: assessment?.estimates?.key ?? null,
      code: assessment?.code ?? result.body?.code ?? null,
      error: assessment?.reason ?? result.body?.error ?? null,
    };
    rows.push(row);
    const flag = row.available && row.semantic ? 'ok ' : 'FAIL';
    console.log(
      `#${String(i).padStart(3, '0')} ${flag} ${target.id.padEnd(16)} ${String(result.status).padEnd(4)} ${String(row.wall_ms).padStart(7)} мс`
      + (row.error ? ` | ${String(row.error).slice(0, 80)}` : ''),
    );
    if (i % args.healthEvery === 0) {
      // eslint-disable-next-line no-await-in-loop
      const mid = await health(args.api);
      console.log(`    health: VRAM ${mid.vram_alloc_mb} МБ, пик ${mid.vram_peak_mb} МБ, запросов ${mid.requests}, ошибок ${mid.errors}`);
    }
  }
  const after = await health(args.api);

  const times = rows.map((row) => row.wall_ms).sort((a, b) => a - b);
  const mean = times.length ? times.reduce((sum, value) => sum + value, 0) / times.length : null;
  const p95 = times.length ? times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] : null;
  const ok = rows.filter((row) => row.available && row.semantic);
  const failures = rows.filter((row) => !(row.available && row.semantic));

  const report = {
    label: args.label,
    generated_at: new Date().toISOString(),
    api: args.api,
    calls: args.calls,
    targets: targets.map((item) => item.id),
    cyrillic_path: cyrillicPath,
    duration_s: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
    service_before: before,
    service_after: after,
    metrics: {
      calls: rows.length,
      successful: ok.length,
      failed: failures.length,
      json_valid_pct: rows.length ? Number(((ok.length / rows.length) * 100).toFixed(2)) : 0,
      mean_ms: mean === null ? null : Math.round(mean),
      p95_ms: p95,
      min_ms: times[0] ?? null,
      max_ms: times[times.length - 1] ?? null,
      vram_alloc_before_mb: before.vram_alloc_mb ?? null,
      vram_alloc_after_mb: after.vram_alloc_mb ?? null,
      vram_peak_mb: after.vram_peak_mb ?? null,
      vram_growth_mb:
        Number.isFinite(before.vram_alloc_mb) && Number.isFinite(after.vram_alloc_mb)
          ? Number((after.vram_alloc_mb - before.vram_alloc_mb).toFixed(1))
          : null,
      leaked_tempo_values: rows.filter((row) => row.leaked_tempo !== null).length,
      leaked_key_values: rows.filter((row) => row.leaked_key !== null).length,
    },
    errors: failures,
    rows,
  };

  console.log('\nИТОГ');
  console.log(`  вызовов: ${report.metrics.calls}, успешных: ${report.metrics.successful}, валидный JSON: ${report.metrics.json_valid_pct} %`);
  console.log(`  время: среднее ${report.metrics.mean_ms} мс, p95 ${report.metrics.p95_ms} мс, всего ${report.duration_s} с`);
  console.log(`  VRAM: ${report.metrics.vram_alloc_before_mb} → ${report.metrics.vram_alloc_after_mb} МБ (пик ${report.metrics.vram_peak_mb} МБ)`);
  console.log(`  протечек чисел темпа/тона: ${report.metrics.leaked_tempo_values} / ${report.metrics.leaked_key_values}`);

  if (args.out) {
    const target = path.resolve(projectRoot, args.out);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`Отчёт: ${path.relative(projectRoot, target)}`);
  }
  if (failures.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
