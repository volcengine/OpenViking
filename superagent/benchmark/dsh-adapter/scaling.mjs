#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The scaling evidence for the NDJSON line splitter: one frame arriving in
// pipe-sized chunks, at several frame sizes. A linear splitter holds
// milliseconds-per-megabyte flat; a quadratic one doubles it with every
// doubling of the frame. Run it from any checkout (it imports that tree's
// `jsonrpc-peer.mjs`) and compare the two tables:
//
//   node superagent/benchmark/dsh-adapter/scaling.mjs
//   node superagent/benchmark/dsh-adapter/scaling.mjs --sizes 2,4,8,12 --chunk 16384

import { JsonRpcPeer } from '../../packages/daemon/src/runtime/jsonrpc-peer.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const sizes = String(option('--sizes', '2,4,8,12')).split(',').map(Number);
const chunkBytes = Number(option('--chunk', 16 * 1024));
const repeats = Number(option('--repeats', 1));
const maxFrameBytes = Number(option('--max-bytes', 16_000_000));

const lineFor = (megabytes) => {
  const payload = 'x'.repeat(Math.round(megabytes * 1024 * 1024));
  return `${JSON.stringify({
    jsonrpc: '2.0',
    method: 'session.event',
    params: { sessionId: 'scaling', event: { type: 'request/header', data: { blob: payload } } },
  })}\n`;
};

console.log(`NDJSON line splitter scaling (${(chunkBytes / 1024)} KiB chunks, best CPU of ${repeats} run(s))`);
console.log('size_MiB  line_bytes  ms/frame  ns/byte');
for (const megabytes of sizes) {
  const line = lineFor(megabytes);
  let best = Infinity;
  let seen = 0;
  for (let attempt = 0; attempt < repeats + 1; attempt += 1) {
    const peer = new JsonRpcPeer({ write() {}, label: 'scaling', maxFrameBytes, onMessage() { seen += 1; } });
    const started = process.hrtime.bigint();
    for (let offset = 0; offset < line.length; offset += chunkBytes) {
      peer.read(line.slice(offset, offset + chunkBytes));
    }
    const elapsed = Number(process.hrtime.bigint() - started);
    if (attempt > 0) best = Math.min(best, elapsed);
  }
  const ms = best / 1e6;
  console.log(`${String(megabytes).padStart(8)}  ${String(line.length).padStart(10)}  ${ms.toFixed(1).padStart(8)}  ${(best / line.length).toFixed(2).padStart(6)}  (frames seen: ${seen})`);
}
