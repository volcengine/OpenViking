// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initializeLarkReceipts, readReceipts, saveReceipts, watchReceipts } from '../src/lark-receipt-settings.mjs';

for (const failure of ['startup', 'runtime']) {
  test(`receipt settings survive ${failure} watch failure and still reload`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-watch-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    initializeLarkReceipts(dir);
    const initial = readReceipts(dir);
    const saved = saveReceipts(dir, { ...initial, group: false }, initial);
    const watcher = Object.assign(new EventEmitter(), { close: t.mock.fn() });
    const error = Object.assign(new Error('watch limit'), { code: 'ENOSPC' });
    const updates = [];
    t.mock.method(fs, 'watch', () => {
      if (failure === 'startup') throw error;
      return watcher;
    });
    const poll = t.mock.method(fs, 'watchFile', () => {});
    const stop = t.mock.method(fs, 'unwatchFile', () => {});
    const logger = { warn: t.mock.fn() };
    const handle = watchReceipts(dir, value => updates.push(value), logger);
    assert.deepEqual(updates[0], saved);
    if (failure === 'runtime') watcher.emit('error', error);
    assert.ok(updates.every(value => value.enabled && !value.group));
    assert.equal(logger.warn.mock.calls[0].arguments[1].code, 'ENOSPC');
    const [file, options, refresh] = poll.mock.calls[0].arguments;
    assert.equal(file, path.join(dir, 'lark-receipts.json'));
    assert.equal(options.persistent, false);
    saveReceipts(dir, { ...saved, enabled: false }, saved);
    refresh();
    assert.equal(updates.at(-1).enabled, false);
    handle.close();
    assert.deepEqual(stop.mock.calls[0].arguments, [file, refresh]);
  });
}
