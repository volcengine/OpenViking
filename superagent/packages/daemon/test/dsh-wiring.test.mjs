// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The composition root's DSH wiring: the launch of the one shared process (the
// overlay this module's single source writes, the instance's private roots, a
// sanitized environment) and the ordering of the engine's first lease — the
// client is started, and its settings migrated, before any session is bound.
// No process is spawned here: the real 0.3.0 line runs in dsh-live/dsh-engine.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createLogger } from '../src/logger.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { buildDshOverlay, dshOverlayPath } from '../src/dsh-profile.mjs';
import { dshAgentsHomePath, dshHomePath } from '../src/dsh-config.mjs';
import { DshLeaseTransport } from '../src/runtime/drivers/dsh.mjs';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-wiring-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const config = {
    dataDir,
    workspace,
    lockPath: path.join(dataDir, 'daemon.lock'),
    connectors: [],
    profile: 'test-profile',
    actionSocketPath: path.join(dataDir, 'actions.sock'),
    dshBin: '/opt/ovsa-test/dsh',
    dshHomeMode: 'isolated',
    dshStartTimeoutMs: 12_345,
    dshRecycleSealedSessions: 7,
    dshRecycleIdleMs: 90_000,
    dshWorkerConcurrency: 0,
    dshSkillRoots: ['workspace-dsh', 'data-dsh'],
  };
  const daemon = new PersonalAgentDaemon(config, createLogger('error'));
  return { root, dataDir, workspace, config, daemon };
}

describe('the daemon owns one native DSH process', { concurrency: false }, () => {
  it('launches the frozen profile with the generated overlay and private DSH roots', () => {
    const { root, dataDir, workspace, config, daemon } = fixture();
    try {
      const client = daemon.createDshClient();
      assert.equal(client.launch.bin, '/opt/ovsa-test/dsh');
      assert.deepEqual(client.launch.args, [
        '--profile', 'sdk-preset',
        '--patch', dshOverlayPath({ dataDir }),
      ]);
      assert.equal(client.launch.cwd, workspace);
      // The file the launch points at is the single-source overlay, byte for byte.
      assert.deepEqual(JSON.parse(fs.readFileSync(client.launch.args[3], 'utf8')), buildDshOverlay());
      // Instance-private roots, never the host's ~/.dsh.
      assert.equal(client.launch.env.DSH_HOME, dshHomePath({ dataDir }));
      assert.equal(client.launch.env.DSH_AGENTS_HOME, dshAgentsHomePath({ dataDir }));
      assert.equal(client.launch.env.DSH_HOME.startsWith(dataDir), true);
      // No router or task authority may reach the shared process.
      process.env.PERSONAL_AGENT_AUTHORITY = 'must-not-leak';
      try {
        const fresh = daemon.createDshClient();
        assert.equal(Object.keys(fresh.launch.env).some((key) => /^PERSONAL_AGENT_/i.test(key)), false);
      } finally {
        delete process.env.PERSONAL_AGENT_AUTHORITY;
      }
      assert.equal(client.recycleSealedSessions, 7, 'the D3 threshold comes from config');
      assert.equal(client.recycleIdleMs, 90_000, 'the idle window comes from config too');
      assert.equal(client.timeouts.startTimeoutMs, 12_345);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts the shared client before the first lease when the engine reaches for one', async () => {
    const calls = [];
    const client = {
      running: false,
      lease(spec) {
        calls.push(`lease:${spec.role}`);
        throw new Error('stop after the bind');
      },
      onConnectionLost() { return () => {}; },
    };
    const transport = new DshLeaseTransport(client, async () => {
      calls.push('ready');
      client.running = true;
      return client;
    });
    await assert.rejects(
      transport.start(
        () => ({ lease: { spec: { role: 'router' }, resumeSessionId: null } }),
        async () => {},
      ),
      /stop after the bind/,
    );
    assert.deepEqual(calls, ['ready', 'lease:router'], 'started and migrated before any bind');
  });
});
