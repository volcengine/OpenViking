// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The fixture shared by the DSH 0.3 native-session suites: a temporary
// instance whose `dsh` is `fake-dsh.mjs`, the generated launch overlay, and a
// started-on-demand `DshSessionClient`. Both the client suite (binding,
// sealing, recycling) and the settings-migration suite drive the same client
// over the same fake, so the launch contract is installed once.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DshSessionClient } from '../src/dsh-client.mjs';
import { dshLaunchArgs, sanitizeDshEnv } from '../src/dsh-runtime.mjs';
import { installNodeCommand } from './fake-executable.mjs';

const FAKE_DSH = fileURLToPath(new URL('./fake-dsh.mjs', import.meta.url));

/** The bind every case starts from; `cwd` is the fixture workspace. */
const SPEC = Object.freeze({
  role: 'router', owner: 'router', policy: 'policy text', cwd: '',
  skillDirs: [], socketPath: '/tmp/ovsa.sock', authority: 'token-1',
});

function readRequests(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * Install an isolated native-session client.
 * @param t - the node:test context; its `after` stops the client and removes the root.
 * @param options.prefix - temp-directory prefix.
 * @param options.recycleSealedSessions - the client's recycle threshold, when set.
 * @param options.env - extra environment for the fake child.
 */
export function createDshClientFixture(t, {
  prefix = 'superagent-dsh-client-', recycleSealedSessions, env = {},
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(root, 0o700);
  const binDirectory = path.join(root, 'bin');
  fs.mkdirSync(binDirectory, { mode: 0o700 });
  const bin = installNodeCommand(binDirectory, 'dsh', { file: FAKE_DSH });
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { mode: 0o700 });
  const run = path.join(dataDir, 'dsh', 'run');
  fs.mkdirSync(run, { recursive: true, mode: 0o700 });
  const overlay = path.join(run, 'ovsa-overlay.json');
  fs.writeFileSync(overlay, '[]\n', { mode: 0o600 });
  const logPath = path.join(root, 'fake-dsh.jsonl');
  const client = new DshSessionClient({
    launch: {
      bin,
      args: dshLaunchArgs({ patchPath: overlay }),
      cwd: workspace,
      env: { ...sanitizeDshEnv(process.env, { dataDir }), FAKE_DSH_LOG: logPath, ...env },
    },
    handshake: { cwd: workspace, provider: 'deepseek-official', model: 'deepseek-flash' },
    timeouts: { startTimeoutMs: 20_000, controlTimeoutMs: 10_000, recycleGraceMs: 2_000 },
    ...(recycleSealedSessions === undefined ? {} : { recycleSealedSessions }),
  });
  t.after(async () => {
    await client.stop().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, dataDir, workspace, bin, logPath, client, overlay,
    spec: { ...SPEC, cwd: workspace },
    requests: () => readRequests(logPath),
  };
}
