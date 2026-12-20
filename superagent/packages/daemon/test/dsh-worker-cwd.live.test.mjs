// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A session's directory is part of the bind (SPEC §5.2): the shared DSH
// process starts every session in the instance workspace, so the sessions
// plugin must move a bound worker into its task directory before the first
// turn. This is the live counterpart of the plugin unit assertion: it opens a
// real DSH session through the daemon's client and reads the effective
// directory back from `session/working-directory/get`.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { createLogger } from '../src/logger.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { liveWorkerDaemonConfig, prepareLiveWorkerRoot, realDshAvailability } from './real-dsh.mjs';

const availability = await realDshAvailability();
const liveSkip = availability.ok ? false : availability.reason;
const logger = createLogger('error');

test('a bound worker session opens in its task directory, not the shared workspace', { skip: liveSkip }, async (t) => {
  const { root, dataDir, workspace, home, taskDir } = prepareLiveWorkerRoot({ prefix: 'ovsa-dsh-cwd-', taskId: 't24' });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const socketPath = localSocketPath(dataDir);
  const api = await startActionApi({
    socketPath, logger,
    service: { tools: () => [{ name: 'task_report', description: 'report', inputSchema: { type: 'object' } }] },
  });
  let client = null;
  t.after(async () => {
    await client?.stop({ graceMs: 5_000 }).catch(() => {});
    await stopActionApi(api).catch(() => {});
    process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const daemon = new PersonalAgentDaemon(
    liveWorkerDaemonConfig({ dataDir, workspace, socketPath, bin: availability.bin }), logger);
  client = daemon.createDshClient();
  await client.start();

  const lease = client.lease({
    role: 'worker', owner: 'task:t24', policy: 'cwd fixture', cwd: taskDir,
    skillDirs: [], socketPath, authority: 'cwd-fixture-authority',
  });
  const opened = await lease.open();
  assert.equal(fs.realpathSync(opened.cwd), fs.realpathSync(taskDir),
    'the session works in the bind cwd, not the process workspace');
  await lease.release();
});
