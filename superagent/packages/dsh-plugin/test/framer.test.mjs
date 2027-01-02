// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// One frame per LF, over raw bytes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DSH_MAX_FRAME_BYTES } from '../../daemon/src/dsh-host/manager.mjs';
import { LineFramer, MAX_FRAME_BYTES } from '../src/framer.ts';

function collect(options = {}) {
  const frames = [];
  const oversized = [];
  const framer = new LineFramer({ onFrame: text => frames.push(text), onOversized: prefix => oversized.push(prefix), ...options });
  return { framer, frames, oversized };
}

test('only the line over the limit is dropped, and the stream goes on', () => {
  const { framer, frames, oversized } = collect({ maxFrameBytes: 8 });
  framer.push('123456789');
  framer.push('abcdefgh\n');
  framer.push('ok\n');
  framer.end();
  assert.deepEqual(frames, ['ok']);
  assert.deepEqual(oversized, ['123456789']);
});

test('U+2028, U+2029 and CR are handled as the stock transport does: only LF ends a frame', () => {
  const { framer, frames } = collect();
  framer.push('a\u2028b\u2029c\r\n\n  \nd');
  framer.end();
  assert.deepEqual(frames, ['a\u2028b\u2029c', 'd'], 'blank lines are none, and EOF completes the last');
});

test('a chunk boundary inside a character does not corrupt it', () => {
  const { framer, frames } = collect();
  for (const byte of Buffer.from('你好，世界\n')) framer.push(Buffer.from([byte]));
  assert.deepEqual(frames, ['你好，世界']);
});

test('both ends of the protocol have the same bound, and a frame exactly at it is kept', () => {
  assert.equal(MAX_FRAME_BYTES, DSH_MAX_FRAME_BYTES);
  const { framer, frames, oversized } = collect();
  framer.push(`${'a'.repeat(MAX_FRAME_BYTES)}\n${'b'.repeat(MAX_FRAME_BYTES + 1)}\nafter\n`);
  assert.deepEqual(frames.map(frame => frame.length), [MAX_FRAME_BYTES, 5]);
  assert.deepEqual(oversized, ['b'.repeat(512)]);
});
