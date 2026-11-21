// Пробник MOSS-Audio: трек → оценка модели, с числами.
//
// ЗАЧЕМ ЭТОТ ФАЙЛ. Оценка MOSS — текст. Текст нельзя сравнить «на глаз»
// между двумя конфигурациями модели (4-бит, 8-бит, bf16): иначе вывод
// будет мнением. Поэтому пробник приводит ответ к измеримым величинам:
//   • темп, названный моделью (регуляркой из текста), и его ошибка относительно
//     ИЗМЕРЕННОГО темпа (файл «правды» — --truth);
//   • лад, названный моделью;
//   • повторяемость: сколько прогонов дали один и тот же темп и лад;
//   • скорость: токенов в секунду и время ответа.
//
// ПРАВДА ОТДЕЛЬНО. Файл правды готовится замером (librosa — см. отчёт
// эксперимента), и модель его не видит. Если правды нет, пробник честно
// пишет «нет данных» вместо нуля.
//
// ПРИМЕР.
//   node scripts/probe-moss.mjs public/demo/preview.wav --repeats 3
//   node scripts/probe-moss.mjs --truth docs/evidence/moss/truth.json \
//     --repeats 3 --label 4bit --out docs/evidence/moss/4bit.json

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mossAnalyzeFile, mossHealth } from '../server/deepdive/moss/client.js';
import { extractEstimates, MUSIC_ANALYSIS_PROMPT } from '../server/deepdive/moss/assessment.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

/** Разбор аргументов: --repeats, --truth, --out, --label, --prompt, --tokens, --max-tokens. */
function parseArgs(argv) {
  const args = {
    files: [],
    repeats: 1,
    truth: null,
    out: null,
    label: 'probe',
    prompt: MUSIC_ANALYSIS_PROMPT,
    maxNewTokens: 200,
    compare: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repeats') args.repeats = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--truth') args.truth = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--label') args.label = argv[++i];
    else if (arg === '--compare') {
      // Всё, что после --compare, — пути к отчётам для сопоставления.
      args.compare = argv.slice(i + 1).filter((value) => !value.startsWith('--'));
      break;
    } else if (arg === '--max-tokens') args.maxNewTokens = Math.max(16, Number(argv[++i]) || 200);
    else if (arg === '--prompt') {
      const value = argv[++i] || '';
      // Промпт-файл читаем с диска, короткую строку берём как есть.
      args.prompt = existsSync(value) ? '' : value;
      args.promptFile = existsSync(value) ? value : null;
    } else if (!arg.startsWith('--')) args.files.push(arg);
  }
  return args;
}

/**
 * Сопоставление отчётов разных конфигураций: одна таблица, чтобы решение
 * о квантизации принималось по числам, а не по впечатлению.
 */
async function compareReports(paths) {
  const reports = [];
  for (const file of paths) {
    const raw = await readFile(path.resolve(projectRoot, file), 'utf8');
    reports.push({ path: file, report: JSON.parse(raw) });
  }
  console.log('Конфигурация | файл | темп модели | правда | ошибка BPM | лад модели | правда | согласие | ток/с');
  console.log('---|---|---|---|---|---|---|---|---');
  for (const { report } of reports) {
    const service = report.service ?? {};
    let errorSum = 0;
    let errorCount = 0;
    let speedSum = 0;
    let speedCount = 0;
    for (const entry of report.files ?? []) {
      const tempos = entry.consistency?.tempo_values ?? [];
      const counts = new Map();
      for (const value of tempos) {
        if (value === null) continue;
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      const modelTempo = top ? top[0] : null;
      const truthBpm = entry.truth?.bpm ?? null;
      const error = Number.isFinite(modelTempo) && Number.isFinite(truthBpm)
        ? Number((modelTempo - truthBpm).toFixed(1))
        : null;
      if (error !== null) {
        errorSum += Math.abs(error);
        errorCount += 1;
      }
      const keys = entry.consistency?.key_values ?? [];
      const keyCounts = new Map();
      for (const value of keys) {
        if (!value) continue;
        keyCounts.set(value, (keyCounts.get(value) ?? 0) + 1);
      }
      const modelKey = [...keyCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '—';
      const speeds = (entry.runs ?? []).map((run) => run.tokens_per_s).filter(Number.isFinite);
      const speed = speeds.length ? Number((speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(2)) : null;
      if (speed !== null) {
        speedSum += speed;
        speedCount += 1;
      }
      console.log([
        report.label ?? '—',
        entry.file,
        modelTempo ?? '—',
        truthBpm ?? '—',
        error ?? '—',
        modelKey,
        entry.truth?.key ?? '—',
        entry.consistency?.tempo_agreement ?? '—',
        speed ?? '—',
      ].join(' | '));
    }
    const meanError = errorCount ? Number((errorSum / errorCount).toFixed(2)) : null;
    const meanSpeed = speedCount ? Number((speedSum / speedCount).toFixed(2)) : null;
    console.log(`\nИТОГ ${report.label ?? '—'}: средняя ошибка темпа ${meanError ?? '—'} BPM | средняя скорость ${meanSpeed ?? '—'} ток/с | VRAM ${service.vram_alloc_mb ?? '—'} МБ | загрузка ${service.model_load_s ?? '—'} с`);
  }
}

async function loadTruth(file) {
  if (!file) return null;
  const raw = await readFile(path.resolve(projectRoot, file), 'utf8');
  const payload = JSON.parse(raw);
  // Правда лежит в объекте с полем files (см. scripts/build-moss-bench.mjs).
  // Берём и плоский вид — на случай, если файл положили без обёртки.
  return payload?.files ?? payload;
}

async function loadPrompt(args) {
  if (!args.promptFile) return args.prompt;
  return (await readFile(path.resolve(projectRoot, args.promptFile), 'utf8')).trim();
}

/**
 * Один прогон по файлу: ответ модели + разобранные оценки + замер времени.
 */
async function runOnce(file, prompt, maxNewTokens) {
  const started = Date.now();
  const result = await mossAnalyzeFile(file, { prompt, maxNewTokens });
  return {
    text: result.text,
    estimates: extractEstimates(result.text),
    audio_seconds: result.audio_seconds,
    new_tokens: result.new_tokens,
    elapsed_s: result.elapsed_s,
    tokens_per_s: result.tokens_per_s,
    wall_s: Number(((Date.now() - started) / 1000).toFixed(2)),
  };
}

/**
 * Согласованность ответов по повторам: сколько прогонов совпало по темпу
 * и по ладу. Модель детерминирована (жадный разбор), поэтому разброс —
 * это не «разные формулировки», а разные ответы.
 */
function consistency(runs) {
  const tempos = runs.map((run) => run.estimates.tempo_bpm ?? null);
  const keys = runs.map((run) => run.estimates.key ?? null);
  const count = (values) => {
    const tally = new Map();
    for (const value of values) {
      if (value === null) continue;
      tally.set(value, (tally.get(value) ?? 0) + 1);
    }
    return tally;
  };
  const tempoTally = count(tempos);
  const keyTally = count(keys);
  const tempoTop = Math.max(0, ...tempoTally.values());
  const keyTop = Math.max(0, ...keyTally.values());
  const named = tempos.filter((value) => value !== null).length;
  return {
    repeats: runs.length,
    tempo_values: tempos,
    key_values: keys,
    // Доля прогонов, где модель назвала темп.
    tempo_named: named,
    // Согласие по темпу и ладу: 1 — все прогоны назвали одно и то же.
    tempo_agreement: named ? Number((tempoTop / named).toFixed(3)) : null,
    key_agreement: keyTally.size ? Number((keyTop / Math.max(1, keys.filter(Boolean).length)).toFixed(3)) : null,
  };
}

/** Ошибка темпа модели относительно измеренного: в BPM и в процентах. */
function tempoError(modelBpm, trueBpm) {
  if (!Number.isFinite(modelBpm) || !Number.isFinite(trueBpm)) return null;
  const delta = Number((modelBpm - trueBpm).toFixed(2));
  return {
    model_bpm: modelBpm,
    true_bpm: trueBpm,
    delta_bpm: delta,
    delta_pct: Number(((delta / trueBpm) * 100).toFixed(2)),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.compare) {
    await compareReports(args.compare);
    return;
  }
  const files = args.files.length
    ? args.files.map((file) => path.resolve(projectRoot, file))
    : [path.resolve(projectRoot, 'public/demo/preview.wav')];
  const prompt = await loadPrompt(args);
  const truth = await loadTruth(args.truth);

  let health = null;
  try {
    health = await mossHealth();
  } catch (err) {
    console.error(`Сервис MOSS недоступен: ${err?.message || err}`);
    console.error('Поднимите сервис и повторите: powershell -ExecutionPolicy Bypass -File moss_service_ctl.ps1 -Action start');
    process.exitCode = 1;
    return;
  }

  console.log(`Сервис: ${health.status} | ${health.model} | VRAM ${health.vram_alloc_mb} МБ`);
  console.log(`Пробник «${args.label}»: файлов ${files.length}, повторов ${args.repeats}\n`);

  const report = {
    label: args.label,
    started_at: new Date().toISOString(),
    service: health,
    prompt,
    repeats: args.repeats,
    truth_file: args.truth || null,
    files: [],
  };

  for (const file of files) {
    // Ключ правды — со слэшами (так он записан в truth.json), независимо от ОС.
    const relative = path.relative(projectRoot, file).replace(/\\/g, '/') || file;
    const runs = [];
    for (let i = 0; i < args.repeats; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const run = await runOnce(file, prompt, args.maxNewTokens);
      runs.push(run);
      const tempo = run.estimates.tempo_bpm ?? '—';
      const key = run.estimates.key ?? '—';
      console.log(`  ${relative} #${i + 1}: ${run.elapsed_s} с, ${run.new_tokens} токенов, ${run.tokens_per_s} ток/с | темп ${tempo} | лад ${key}`);
    }
    const trueInfo = truth?.[relative] ?? truth?.[file] ?? null;
    const consistencyInfo = consistency(runs);
    const errors = runs
      .map((run) => tempoError(run.estimates.tempo_bpm, trueInfo?.bpm))
      .filter((value) => value !== null);
    const meanAbsError = errors.length
      ? Number((errors.reduce((sum, value) => sum + Math.abs(value.delta_bpm), 0) / errors.length).toFixed(2))
      : null;
    const entry = {
      file: relative,
      truth: trueInfo ?? null,
      runs,
      consistency: consistencyInfo,
      tempo_errors: errors,
      mean_abs_tempo_error_bpm: meanAbsError,
      mean_abs_tempo_error_pct: errors.length && trueInfo?.bpm
        ? Number(((meanAbsError / trueInfo.bpm) * 100).toFixed(2))
        : null,
    };
    report.files.push(entry);

    const tokens = runs.map((run) => run.tokens_per_s).filter((value) => Number.isFinite(value));
    const meanSpeed = tokens.length ? Number((tokens.reduce((a, b) => a + b, 0) / tokens.length).toFixed(2)) : null;
    entry.mean_tokens_per_s = meanSpeed;
    console.log(`  → темп назван в ${consistencyInfo.tempo_named}/${runs.length} прогонах, согласие ${consistencyInfo.tempo_agreement ?? '—'}`);
    if (meanAbsError !== null) {
      console.log(`  → ошибка темпа: в среднем ${meanAbsError} BPM (${entry.mean_abs_tempo_error_pct} %) против измеренных ${trueInfo.bpm} BPM`);
    } else {
      console.log('  → ошибка темпа: нет данных (правда не задана или модель не назвала темп)');
    }
    console.log('');
  }

  if (args.out) {
    const target = path.resolve(projectRoot, args.out);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`Отчёт: ${path.relative(projectRoot, target)}`);
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
