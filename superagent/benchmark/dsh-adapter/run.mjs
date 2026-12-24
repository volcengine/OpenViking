#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Run the DSH adapter micro-benchmarks.
//
//   node superagent/benchmark/dsh-adapter/run.mjs
//   node superagent/benchmark/dsh-adapter/run.mjs --scenario peer/request-roundtrip
//   node superagent/benchmark/dsh-adapter/run.mjs --json /tmp/dsh-perf.json
//   node superagent/benchmark/dsh-adapter/run.mjs --json /tmp/after.json --compare /tmp/dsh-perf.json
//
// No real `dsh` is started and no model is called: every scenario runs our
// adapter code against in-memory fakes (see scenarios.mjs).

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { environmentMeta, formatRate, formatResults, measureScenario } from './harness.mjs';
import { scenarios, scenarioByName } from './scenarios.mjs';

function parseArgs(argv) {
  const options = { samples: 15, seed: 20261220, json: null, compare: null, list: false, quick: false, scenario: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => argv[++index];
    if (arg === '--samples') options.samples = Number(value());
    else if (arg === '--seed') options.seed = Number(value());
    else if (arg === '--json') options.json = value();
    else if (arg === '--compare') options.compare = value();
    else if (arg === '--scenario') options.scenario.push(...String(value()).split(',').filter(Boolean));
    else if (arg === '--list') options.list = true;
    else if (arg === '--quick') options.quick = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const USAGE = `usage: node superagent/benchmark/dsh-adapter/run.mjs [options]

  --scenario name[,name]  run only these scenarios (default: all)
  --samples N             samples per scenario (default: 15)
  --seed N                seed for generated input (default: 20261220)
  --json PATH             write the results as JSON
  --compare PATH          compare against an earlier --json result, print speedups
  --quick                 fewer samples (a smoke run, not a number to report)
  --list                  list the scenarios and exit
`;

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (options.list) {
  for (const entry of scenarios) process.stdout.write(`${entry.name}\t${entry.unit}\t${entry.description}\n`);
  process.exit(0);
}

const selected = options.scenario.length > 0
  ? options.scenario.map((name) => {
    const found = scenarioByName.get(name);
    if (!found) throw new Error(`unknown scenario: ${name}\nknown: ${scenarios.map((entry) => entry.name).join(', ')}`);
    return found;
  })
  : scenarios;

const meta = environmentMeta({ cwd: fileURLToPath(new URL('../../..', import.meta.url)), seed: options.seed });
process.stdout.write(`DSH adapter benchmark (harness v${meta.harnessVersion})\n`);
process.stdout.write(`  node ${meta.node} (${meta.v8}) on ${meta.platform}, ${meta.cpu} x${meta.cpuCount}\n`);
process.stdout.write(`  revision ${meta.revision ?? 'unknown'}${meta.dirty ? ` +${meta.dirty} uncommitted` : ''}, seed ${meta.seed}\n`);
process.stdout.write(`  measured: adapter CPU (user+system) per operation; wall p95 for context\n\n`);

const results = [];
for (const entry of selected) {
  process.stdout.write(`running ${entry.name} ...\n`);
  const result = await measureScenario(entry, {
    seed: options.seed,
    samples: options.quick ? 3 : options.samples,
    minSampleMs: options.quick ? 10 : 40,
  });
  results.push(result);
  process.stdout.write(`  ${entry.name}: ${formatRate(result.cpuOpsPerSec)} ops/s, ${(result.cpuNsPerOp / 1e3).toFixed(2)} µs cpu/op\n`);
}

const baseline = options.compare ? JSON.parse(fs.readFileSync(options.compare, 'utf8')) : null;
process.stdout.write('\n');
const table = formatResults(results, baseline);
process.stdout.write(`${table.table}\n`);
if (baseline) {
  process.stdout.write(`\ngeometric mean speedup over ${table.compared} comparable scenarios: ${table.geometricSpeedup.toFixed(2)}x\n`);
}

if (options.json) {
  const payload = {
    meta: { ...meta, baseline: baseline?.meta ?? null, command: process.argv.slice(1).join(' ') },
    results,
  };
  fs.writeFileSync(options.json, `${JSON.stringify(payload, null, 2)}\n`);
  process.stdout.write(`\nwrote ${options.json}\n`);
}
