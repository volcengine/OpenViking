// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A small, dependency-free timing harness for the DSH adapter's pure-JS hot
// paths. It measures CPU (user+system) and wall time per operation, per sample,
// and reports the median/p95/p99 over samples so one scheduler hiccup cannot
// become a number.
//
// What it deliberately does not do: start a real `dsh` process, call a model or
// run a tool. Every scenario below runs our adapter code against fake peers,
// fake leases and fake children, so the number is the adapter's own CPU, not
// the model's or DSH's.

import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export const HARNESS_VERSION = 1;

// A deterministic PRNG (mulberry32): a scenario that needs generated input gets
// the same bytes for the same seed, on every machine and every run.
export function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// One sample's per-operation wall and CPU nanoseconds, plus the raw sample.
function perOp(sample) {
  return {
    wallNsPerOp: (sample.wallNs / sample.ops),
    cpuNsPerOp: (sample.cpuNs / sample.ops),
  };
}

export function summarize(samples) {
  const perOperation = samples.map(perOp);
  const wall = perOperation.map((entry) => entry.wallNsPerOp).sort((left, right) => left - right);
  const cpu = perOperation.map((entry) => entry.cpuNsPerOp).sort((left, right) => left - right);
  const p50Wall = percentile(wall, 0.5);
  return {
    samples: samples.length,
    opsPerSample: samples[0]?.ops ?? 0,
    totalOps: samples.reduce((total, sample) => total + sample.ops, 0),
    wallNsPerOp: p50Wall,
    wallP95NsPerOp: percentile(wall, 0.95),
    wallP99NsPerOp: percentile(wall, 0.99),
    cpuNsPerOp: percentile(cpu, 0.5),
    cpuP95NsPerOp: percentile(cpu, 0.95),
    opsPerSec: p50Wall > 0 ? 1e9 / p50Wall : 0,
    cpuOpsPerSec: percentile(cpu, 0.5) > 0 ? 1e9 / percentile(cpu, 0.5) : 0,
  };
}

const nowNs = () => process.hrtime.bigint();

/**
 * Run one scenario. A scenario is:
 *   { name, unit, description, minSampleMs, defaultSamples, setup(), run(ctx, n), teardown?(ctx) }
 * `run` performs `n` operations (returns a promise for async paths), so a
 * sample is always a batch: timers, promise scheduling and GC are amortized
 * over hundreds of operations instead of measured one at a time.
 */
export async function measureScenario(scenario, {
  seed = 20261220,
  samples = scenario.defaultSamples ?? 15,
  minSampleMs = scenario.minSampleMs ?? 40,
  maxOpsPerSample = scenario.maxOpsPerSample ?? 1_000_000,
} = {}) {
  const random = mulberry32(seed);
  const context = await scenario.setup({ random, seed });
  const runOnce = async (ops) => {
    const wallStart = nowNs();
    const cpuStart = process.cpuUsage();
    const done = scenario.run(context, ops);
    if (done && typeof done.then === 'function') await done;
    const cpu = process.cpuUsage(cpuStart);
    return {
      ops,
      wallNs: Number(nowNs() - wallStart),
      cpuNs: (cpu.user + cpu.system) * 1_000,
    };
  };
  try {
    // Warm-up: JIT tiers, caches and the first allocations are not the number.
    let batch = scenario.defaultBatch ?? 1;
    const warmup = scenario.warmup ?? 4;
    for (let attempt = 0; attempt < warmup; attempt += 1) {
      await runOnce(batch);
    }
    // Size the batch so one sample is at least `minSampleMs`. A scenario whose
    // batch is already expensive (a megabyte frame) fixes it instead.
    if (!scenario.fixedBatch) {
      const probe = await runOnce(batch);
      const perOpMs = probe.wallNs / batch / 1e6;
      if (perOpMs > 0) batch = Math.min(maxOpsPerSample, Math.max(batch, Math.ceil(minSampleMs / perOpMs)));
    }
    const collected = [];
    for (let index = 0; index < samples; index += 1) {
      scenario.reset?.(context);
      collected.push(await runOnce(batch));
    }
    return {
      name: scenario.name,
      unit: scenario.unit,
      description: scenario.description,
      seed,
      batch,
      ...summarize(collected),
    };
  } finally {
    await scenario.teardown?.(context);
  }
}

export function gitRevision(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

// How many tracked files differ from HEAD. A before/after artifact pair is only
// comparable if it records whether the tree it measured was the commit or a
// working copy on top of it, which the revision alone cannot say.
export function gitDirtyCount(cwd) {
  try {
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8' }).trim();
    return status === '' ? 0 : status.split('\n').length;
  } catch {
    return null;
  }
}

export function environmentMeta({ cwd = process.cwd(), seed = null } = {}) {
  return {
    harnessVersion: HARNESS_VERSION,
    generatedAt: new Date().toISOString(),
    node: process.versions.node,
    v8: process.versions.v8,
    platform: `${process.platform}-${process.arch}`,
    cpu: cpuModel(),
    cpuCount: cpuCount(),
    revision: gitRevision(cwd),
    dirty: gitDirtyCount(cwd),
    seed,
  };
}

// `os.cpus()` enumerates every core and costs seconds on a large host; the
// metadata is not a measured scenario, so read the model from procfs on Linux
// and only fall back to os.cpus() elsewhere.
function cpuModel() {
  try {
    if (process.platform === 'linux') {
      const match = /^model name\s*:\s*(.+)$/m.exec(fs.readFileSync('/proc/cpuinfo', 'utf8'));
      if (match) return match[1].trim();
    }
  } catch {}
  return os.cpus()?.[0]?.model ?? 'unknown';
}

function cpuCount() {
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus()?.length ?? 0);
}

// ns -> a compact per-operation text: ps/ns/µs/ms.
export function formatNs(ns) {
  if (!Number.isFinite(ns) || ns <= 0) return '0 ns';
  if (ns >= 1e6) return `${(ns / 1e6).toFixed(2)} ms`;
  if (ns >= 1e3) return `${(ns / 1e3).toFixed(2)} µs`;
  return `${ns.toFixed(0)} ns`;
}

export function formatRate(opsPerSec) {
  if (!Number.isFinite(opsPerSec) || opsPerSec <= 0) return '0';
  if (opsPerSec >= 1e6) return `${(opsPerSec / 1e6).toFixed(2)}M/s`;
  if (opsPerSec >= 1e3) return `${(opsPerSec / 1e3).toFixed(2)}k/s`;
  return `${opsPerSec.toFixed(1)}/s`;
}

const columns = (rows) => {
  const widths = rows[0].map((_, index) => Math.max(...rows.map((row) => String(row[index]).length)));
  return rows.map((row) => row.map((cell, index) => String(cell).padEnd(widths[index])).join('  ').trimEnd()).join('\n');
};

/** Print one result set as a table; with `baseline`, add a speedup column. */
export function formatResults(results, baseline = null) {
  const heading = baseline
    ? ['scenario', 'unit', 'cpu/op', 'p95 cpu', 'ops/s', 'speedup', 'batch', 'samples']
    : ['scenario', 'unit', 'cpu/op', 'p95 cpu', 'wall p95', 'ops/s', 'batch', 'samples'];
  const byName = new Map((baseline?.results ?? []).map((entry) => [entry.name, entry]));
  const rows = [heading];
  let composite = 0;
  let counted = 0;
  for (const result of results) {
    const previous = byName.get(result.name);
    const speedup = previous && result.cpuNsPerOp > 0 ? previous.cpuNsPerOp / result.cpuNsPerOp : null;
    if (speedup !== null) {
      composite += Math.log(speedup);
      counted += 1;
    }
    const row = [
      result.name,
      result.unit,
      formatNs(result.cpuNsPerOp),
      formatNs(result.cpuP95NsPerOp),
      ...(baseline ? [] : [formatNs(result.wallP95NsPerOp)]),
      formatRate(result.cpuOpsPerSec),
      ...(baseline ? [speedup === null ? 'n/a' : `${speedup.toFixed(2)}x`] : []),
      String(result.batch),
      String(result.samples),
    ];
    rows.push(row);
  }
  const table = columns(rows);
  if (baseline && counted > 0) {
    return { table, geometricSpeedup: Math.exp(composite / counted), compared: counted };
  }
  return { table, geometricSpeedup: null, compared: 0 };
}

export { median };
