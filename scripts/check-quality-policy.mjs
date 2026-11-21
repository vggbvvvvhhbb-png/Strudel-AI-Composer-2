// Ворота политики качества: quality-policy.yaml ↔ системный промт ↔ код.
//
// ЧТО ПРОВЕРЯЕМ.
// 1. Политика парсится, все ключи промта существуют (fail-closed).
// 2. В промте не осталось неподставленных плейсхолдеров.
// 3. Каждый ключ политики, на который ссылается промт, используется —
//    «мёртвая» политика без потребителя — расхождение.
// 4. Инструменты, режимы и белый список сэмплов совпадают с кодом.
// 5. Ни одно «магическое число» приёмки не разошлось с кодом приёмки.
//
// ЗАЧЕМ ОТДЕЛЬНЫЙ СКРИПТ, если есть тесты. Тесты — для разработчика, этот
// гейт — для CI и для владельца: он печатает, что именно разошлось и где
// править (политика или код), и не требует vitest.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  loadPolicy,
  policyValue,
  policyKeysIn,
  renderPolicy,
  splitLayers,
} from '../server/prompts/policy.js';
import { TOOLS } from '../server/agent/tools.js';
import { MODES } from '../server/agent/modes.js';
import { ACCEPTANCE } from '../src/audio/metrics-report.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = (relative) => readFileSync(join(root, relative), 'utf8');

const problems = [];
const fail = (message) => problems.push(message);

const policy = loadPolicy();
const template = read('server/prompts/system-monumental.md');

// 1. Все ключи промта есть в политике.
const keys = policyKeysIn(template);
for (const key of keys) {
  try {
    policyValue(key, policy);
  } catch (err) {
    fail(`ключ промта «${key}» не найден в quality-policy.yaml (${err.message})`);
  }
}

// 2. Подстановка проходит без остатка.
try {
  const rendered = renderPolicy(template, policy);
  const leftover = rendered.match(/\{\{[^}]*\}\}/g);
  if (leftover) fail(`в промте остались неподставленные плейсхолдеры: ${leftover.join(', ')}`);
} catch (err) {
  fail(`подстановка политики провалилась: ${err.message}`);
}

// 3. Каждый ключ политики используется промтом (без «мусорных» разделов).
const used = new Set(keys);

// 3a. Потребители политики вне системного промта.
//
// ЗАЧЕМ СПИСОК. Системный промт — не единственный, кто читает политику:
// числа рефайна живут в коде (server/deepdive/refine/bands.js) и попадают в
// промт цикла самоулучшения. Ключ без потребителя — мёртвый груз, но
// потребитель не обязан быть системным промтом.
//
// КАК ПРОВЕРЯЕТСЯ. Список нельзя оставить «на веру»: если файл перестанет
// упоминать ключ, гейт обязан это заметить. Поэтому каждый ключ из списка
// ищется в указанном файле как подстрока.
const POLICY_CONSUMERS = [
  {
    file: 'server/deepdive/refine/bands.js',
    keys: [
      'refine_filters.min_cut_energy_share',
      'refine_filters.max_cut_band_gap_db',
      'refine_filters.cutoffs_hpf',
      'refine_filters.cutoffs_lpf',
    ],
  },
];
for (const consumer of POLICY_CONSUMERS) {
  let source = '';
  try {
    source = read(consumer.file);
  } catch (err) {
    fail(`потребитель политики ${consumer.file} не найден: ${err.message}`);
    continue;
  }
  for (const key of consumer.keys) {
    if (!source.includes(key)) {
      fail(`потребитель политики ${consumer.file} больше не читает ключ «${key}» — список POLICY_CONSUMERS устарел`);
      continue;
    }
    used.add(key);
  }
}

const walk = (node, path = '') => {
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    const childPath = path ? `${path}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) walk(value, childPath);
    else if (!used.has(childPath) && !used.has(`${childPath}`)) {
      // Раздел без потребителя: предупреждаем, но не роняем гейт.
      problems.push(`~ ключ политики «${childPath}» промтом не используется (мертвый груз)`);
    }
  }
};
walk(policy);

// 4. Инструменты.
const available = policyValue('tools.available', policy);
const planned = policyValue('tools.planned', policy);
const real = TOOLS.filter((tool) => !tool.planned).map((tool) => tool.id).sort();
const stubs = TOOLS.filter((tool) => tool.planned).map((tool) => tool.id).sort();
if (JSON.stringify([...available].sort()) !== JSON.stringify(real)) {
  fail(`tools.available в политике (${[...available].sort().join(', ')}) не совпадает с реестром (${real.join(', ')})`);
}
if (JSON.stringify([...planned].sort()) !== JSON.stringify(stubs)) {
  fail(`tools.planned в политике (${[...planned].sort().join(', ')}) не совпадает с реестром заглушек (${stubs.join(', ')})`);
}

// 5. Режимы.
for (const [mode, tools] of Object.entries(policyValue('tools.mode_tools', policy))) {
  if (!MODES[mode]) {
    fail(`в политике есть режим «${mode}», которого нет в modes.js`);
    continue;
  }
  if (JSON.stringify(MODES[mode].tools) !== JSON.stringify(tools)) {
    fail(`режим «${mode}»: политика (${tools.join(', ')}) ≠ modes.js (${MODES[mode].tools.join(', ')})`);
  }
}

// 6. Коридоры приёмки — те же, что в коде.
const acceptance = [
  ['target_lufs', ACCEPTANCE.targetLufs],
  ['lufs_corridor_min', ACCEPTANCE.lufsCorridor[0]],
  ['lufs_corridor_max', ACCEPTANCE.lufsCorridor[1]],
  ['true_peak_ceiling_dbtp', ACCEPTANCE.truePeakCeilingDbtp],
  ['headroom_db', ACCEPTANCE.headroomDb],
  ['voice_peak_dbfs', ACCEPTANCE.voicePeakDbfs],
  ['repeatability_lufs_delta_db', ACCEPTANCE.repeatabilityLufsDeltaDb],
];
for (const [key, codeValue] of acceptance) {
  const policyValue_ = policyValue(`audio_acceptance.${key}`, policy);
  if (policyValue_ !== codeValue) {
    fail(`audio_acceptance.${key}: политика ${policyValue_} ≠ код ${codeValue}`);
  }
}

// 7. Белый список сэмплов — в реестре банков.
const banks = JSON.parse(read('server/music/data/sample-banks.json')).banks;
const bankNames = new Set();
for (const bank of Object.values(banks)) {
  for (const name of bank.names || []) bankNames.add(name);
}
for (const name of policyValue('samples.whitelist', policy)) {
  if (typeof name !== 'string') fail(`в samples.whitelist не строка: ${name}`);
  else if (!bankNames.has(name)) fail(`сэмпл «${name}» есть не во всех банках — нет в реестре`);
}

// 8. Слои промта на месте.
try {
  const layers = splitLayers(template);
  if (!layers.doctrine || !layers.rules) fail('промт не разделён на два слоя');
} catch (err) {
  fail(err.message);
}

const hard = problems.filter((line) => !line.startsWith('~'));
const soft = problems.filter((line) => line.startsWith('~'));

for (const line of soft) console.log(line);
if (hard.length) {
  console.error('\n✗ Политика качества разошлась с кодом:');
  for (const line of hard) console.error(`  • ${line}`);
  process.exit(1);
}
console.log(`✓ Политика качества согласована: ключей в промте ${keys.length}, проверок пройдено.`);
