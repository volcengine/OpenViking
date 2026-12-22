#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH-native JSON floor: how long the captured turn's own wire codec takes
// on this host, with no adapter around it. A per-turn number that includes the
// inbound frames cannot beat `parse`; one that also encodes them for a second
// hop pays `parse + stringify`. Report these beside any per-turn speedup.
//
//   node superagent/benchmark/dsh-adapter/floor.mjs
//   node superagent/benchmark/dsh-adapter/floor.mjs --json /tmp/floor.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(
  path.join(here, '../../packages/daemon/test/fixtures/dsh-0.3.0-rc.1-turn.json'), 'utf8',
));
// One captured turn: the `session.event` notifications the adapter parses and
// routes (the same frames `stack/turn-replay` and `driver/turn-replay` feed).
const frames = fixture.frames
  .filter((entry) => entry.dir === 'dsh->daemon' && entry.method === 'session.event')
  .map((entry) => entry.frame)
  .map((frame) => ({ jsonrpc: '2.0', method: 'session.event', params: frame.params }));
const lines = frames.map((frame) => JSON.stringify(frame));
const bytes = lines.reduce((total, line) => total + Buffer.byteLength(line, 'utf8'), 0);
const parsed = lines.map((line) => JSON.parse(line));

const nowNs = () => process.hrtime.bigint();
const best = (iterations, run) => {
  let best = Infinity;
  for (let attempt = 0; attempt <= 3; attempt += 1) {
    const started = nowNs();
    run(iterations);
    const elapsed = Number(nowNs() - started) / iterations;
    if (attempt > 0) best = Math.min(best, elapsed);
  }
  return best;
};

const parse = best(2_000, (count) => { for (let index = 0; index < count; index += 1) for (const line of lines) JSON.parse(line); });
const stringify = best(2_000, (count) => { for (let index = 0; index < count; index += 1) for (const frame of parsed) JSON.stringify(frame); });
const split = best(2_000, (count) => {
  for (let index = 0; index < count; index += 1) {
    const text = lines.map((line) => `${line}\n`).join('');
    let start = 0;
    for (let newline = text.indexOf('\n'); newline >= 0; newline = text.indexOf('\n', start)) {
      text.slice(start, newline);
      start = newline + 1;
    }
  }
});

const result = {
  frames: lines.length,
  bytes,
  parseNsPerTurn: parse,
  stringifyNsPerTurn: stringify,
  splitNsPerTurn: split,
  doubleHopNsPerTurn: parse + stringify + parse,
};
console.log(`captured turn: ${result.frames} frames, ${bytes} bytes of NDJSON`);
console.log(`  JSON.parse       ${(parse / 1e3).toFixed(1)} µs/turn`);
console.log(`  JSON.stringify   ${(stringify / 1e3).toFixed(1)} µs/turn`);
console.log(`  line split only  ${(split / 1e3).toFixed(1)} µs/turn`);
console.log(`  parse + stringify + parse (the re-encoded second hop): ${(result.doubleHopNsPerTurn / 1e3).toFixed(1)} µs/turn`);
const jsonIndex = process.argv.indexOf('--json');
if (jsonIndex >= 0) fs.writeFileSync(process.argv[jsonIndex + 1], `${JSON.stringify(result, null, 2)}\n`);
