// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PersonalAgentDaemon } from '../src/daemon.mjs';

describe('reloading a soul that changed', () => {
  function daemonWith(transition) {
    const calls = [];
    const warnings = [];
    const daemon = {
      logger: { info() {}, error() {}, warn: (message) => warnings.push(message) },
      shuttingDown: false,
      agentRuntime: {
        whenIdle: async () => { calls.push('idle'); },
        transition: async (request) => { calls.push(request.kind); return transition(daemon); },
      },
      reloadSoulWhenIdle: PersonalAgentDaemon.prototype.reloadSoulWhenIdle,
    };
    return { daemon, calls, warnings };
  }

  it('waits for an idle router, asks again when a turn started meanwhile, and reads a change made during a reload', async () => {
    const results = [{ ok: false, reason: 'busy' }, { ok: true }, { ok: true, unchanged: true }];
    const { daemon, calls } = daemonWith((self) => {
      // The soul changed again while the second reload runs.
      if (results.length === 2) self.reloadSoulWhenIdle();
      return results.shift();
    });
    const first = daemon.reloadSoulWhenIdle();
    assert.equal(daemon.reloadSoulWhenIdle(), first, 'one at a time');
    await first;
    assert.deepEqual(calls, ['idle', 'reload-soul', 'idle', 'reload-soul', 'idle', 'reload-soul']);
    assert.equal(daemon.soulReload, null);
  });

  it('stops for a shutdown and keeps a failed reload to the log', async () => {
    const stopping = daemonWith(() => ({ ok: true }));
    stopping.daemon.agentRuntime.whenIdle = async () => { stopping.daemon.shuttingDown = true; };
    await stopping.daemon.reloadSoulWhenIdle();
    assert.deepEqual(stopping.calls, []);
    const failing = daemonWith(() => { throw new Error('replacement failed'); });
    await failing.daemon.reloadSoulWhenIdle();
    assert.deepEqual(failing.warnings, ['soul_reload_failed']);
    assert.equal(failing.daemon.soulReload, null);
  });
});
