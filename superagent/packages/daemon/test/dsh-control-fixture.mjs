// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The fixture shared by the daemon tests that drive a real control subprocess:
// a temporary instance directory, the shared control fake installed as `dsh`
// (see `fake-dsh-control.mjs`), and the JSON state that fake edits.
//
// `instanceDataDir()` is also used by the spawn/launcher test, which needs the
// directory but not the fake.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installNodeCommand } from './fake-executable.mjs';

/** The shared settings/credentials fake, installed into a fixture's bin path. */
export const FAKE_DSH_CONTROL = fileURLToPath(new URL('./fake-dsh-control.mjs', import.meta.url));

/** Parse a JSONL log, or [] when the process never wrote it. */
export function readJsonLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** A 0700 instance dataDir that `t.after` removes. */
export function instanceDataDir(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-control-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.chmodSync(dataDir, 0o700);
  return dataDir;
}

/**
 * Install the control fake for one test.
 * @param t - the node:test context; its `after` removes the installation.
 * @param options.mode - the fake's `FAKE_DSH_MODE` (see fake-dsh-control.mjs).
 * @param options.state - fields merged into the fake's initial state document.
 */
export function createDshControlFixture(t, { mode = 'normal', state = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-dsh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A stand-in the product can start: a shebang script on POSIX, a Node
  // entrypoint on Windows, where CreateProcess cannot run the former.
  const script = installNodeCommand(dir, 'dsh', { file: FAKE_DSH_CONTROL });
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const statePath = path.join(stateDir, 'state.json');
  fs.writeFileSync(statePath, `${JSON.stringify({ revision: 0, providers: {}, credentials: {}, notReady: 0, ...state })}\n`);
  return {
    dir, script, stateDir, statePath,
    env: { ...process.env, FAKE_DSH_STATE: stateDir, FAKE_DSH_MODE: mode },
    calls: () => readJsonLines(path.join(stateDir, 'calls.jsonl')),
    state: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    writeState: (value) => fs.writeFileSync(statePath, `${JSON.stringify(value)}\n`),
  };
}
