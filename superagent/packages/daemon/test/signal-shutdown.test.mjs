// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { createSignalHandler } from '../src/signal-shutdown.mjs';

function fakeProcess({ exitCode = 0, stdout, stderr } = {}) {
  const exits = [];
  return {
    exits,
    exitCode,
    stdout: stdout ?? { destroyed: false, writableLength: 0, write() { throw new Error('nothing to flush'); } },
    stderr: stderr ?? { destroyed: false, writableLength: 0, write() { throw new Error('nothing to flush'); } },
    exit(code) { exits.push(code); },
  };
}

test('a handled signal exits the process once shutdown resolves', async () => {
  const events = [];
  const processRef = fakeProcess();
  const daemon = {
    shutdown: async (signal, exitCode) => {
      events.push(['shutdown', signal, exitCode]);
      // shutdown() itself only sets exitCode; it does not end the process.
      processRef.exitCode = 0;
      events.push(['resolved']);
    },
  };

  await createSignalHandler({ daemon, shutdownTimeoutMs: 20_000, processRef })('SIGTERM');

  assert.deepEqual(events, [['shutdown', 'SIGTERM', 0], ['resolved']]);
  assert.deepEqual(processRef.exits, [0]);
});

test('the final log records are flushed before the process exits', async () => {
  const writes = [];
  const processRef = fakeProcess({
    stdout: {
      destroyed: false,
      writableLength: 12,
      write(chunk, callback) {
        writes.push(chunk);
        callback();
      },
    },
  });
  const daemon = { shutdown: async () => { processRef.exitCode = 0; } };

  await createSignalHandler({ daemon, shutdownTimeoutMs: 20_000, processRef })('SIGINT');

  assert.deepEqual(writes, ['']);
  assert.deepEqual(processRef.exits, [0]);
});

test('a failed shutdown is logged and exits non-zero', async () => {
  const errors = [];
  const processRef = fakeProcess();
  const daemon = { shutdown: async () => { throw new Error('store close failed'); } };

  await createSignalHandler({
    daemon,
    shutdownTimeoutMs: 20_000,
    processRef,
    logger: { error: (...args) => errors.push(args) },
  })('SIGTERM');

  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], 'daemon_shutdown_failed');
  assert.deepEqual(processRef.exits, [1]);
});

test('a shutdown that never resolves is ended by the force timer', async () => {
  const processRef = fakeProcess();
  let exited;
  const exitedPromise = new Promise((resolve) => { exited = resolve; });
  processRef.exit = (code) => { processRef.exits.push(code); exited(); };
  const daemon = { shutdown: () => new Promise(() => {}) };

  void createSignalHandler({
    daemon,
    shutdownTimeoutMs: 5,
    forceExitGraceMs: 5,
    processRef,
  })('SIGTERM');
  await exitedPromise;

  assert.deepEqual(processRef.exits, [1]);
});

test('only the first signal runs shutdown', async () => {
  const processRef = fakeProcess();
  let calls = 0;
  const daemon = { shutdown: async () => { calls += 1; processRef.exitCode = 0; } };
  const handle = createSignalHandler({ daemon, shutdownTimeoutMs: 20_000, processRef });

  await Promise.all([handle('SIGINT'), handle('SIGTERM')]);

  assert.equal(calls, 1);
  assert.deepEqual(processRef.exits, [0]);
});
