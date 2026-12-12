// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The CLI fixture shared by the `ovsa dsh model` suites: a throwaway HOME with
// a one-or-more-instance manifest, the shared control fake installed as `dsh`,
// and its JSON state next to the call log. `runDshModel()` drives the real CLI
// entry point, so what a case measures is argument dispatch, the control
// subprocess and the files those leave behind.
//
// Model CLI cases (`dsh-model.test.mjs`) and migration cases
// (`dsh-model-import.test.mjs`) use the same installation; the migration suite
// asks for the credential document and the competitor plan because those are
// the state an import reads before it writes.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installNodeCommand } from '../../daemon/test/fake-executable.mjs';
import { profilePatchPath } from '../../daemon/test/cli-fixture.mjs';

/** The real CLI entry point these cases drive. */
export const CLI_ENTRY = fileURLToPath(new URL('../bin/ov-superagent.mjs', import.meta.url));
/** The fake control process, shared with the daemon's control-client tests. */
const FAKE_DSH = fileURLToPath(new URL('../../daemon/test/fake-dsh-control.mjs', import.meta.url));

/** Parse a JSONL log, or [] when the process never wrote it. */
export function readJsonLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/**
 * Install an isolated instance whose `dsh` is the control fake.
 * @param t - the node:test context; its `after` removes every temporary directory.
 * @param options.agents - instance ids to declare; the first is the default.
 * @param options.state - fields merged into the fake's initial state document.
 * @param options.credentialDocument - seed `<DSH_HOME>/.credentials.yaml` from
 *   `state.credentials`, the document an import reads before writing.
 * @param options.competitor - write the plan a concurrent CLI process uses to
 *   reach this instance (see `conflict-after-competitor` in the fake).
 */
export function createDshModelFixture(t, {
  agents = ['primary'], state = null, credentialDocument = false, competitor = false,
} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-model-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.ov-superagent', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config, `${JSON.stringify({
    version: 1,
    defaultInstance: agents[0],
    env: {},
    agents: agents.map((id, index) => ({
      id,
      displayName: id === 'primary' ? 'Primary' : 'Secondary',
      channel: 'telegram',
      port: 3738 + index,
      dataDir: path.join(home, 'data', id),
      workspace: path.join(home, 'workspace', id),
      ovConfig: path.join(home, 'ov', `${id}.json`),
      model: 'dsh',
    })),
  }, null, 2)}\n`);

  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-dsh-'));
  t.after(() => fs.rmSync(fakeDir, { recursive: true, force: true }));
  const script = installNodeCommand(fakeDir, 'dsh', { file: FAKE_DSH });
  const stateDir = path.join(fakeDir, 'state');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const statePath = path.join(stateDir, 'state.json');
  const initial = {
    revision: 0, providers: {}, credentials: {}, ...(state ?? {}),
  };
  fs.writeFileSync(statePath, `${JSON.stringify(initial)}\n`);
  const env = {
    ...process.env,
    HOME: home,
    OV_SUPERAGENT_CONFIG: config,
    OV_SUPERAGENT_LANG: 'en',
    DSH_BIN: script,
    FAKE_DSH_STATE: stateDir,
  };

  // The credential document the import reads, seeded from the fixture state so
  // "this reference already holds a value" is visible before the first write.
  if (credentialDocument) {
    const credentialsFile = path.join(home, 'data', agents[0], 'dsh', 'home', '.credentials.yaml');
    fs.mkdirSync(path.dirname(credentialsFile), { recursive: true, mode: 0o700 });
    const seeded = Object.entries(state?.credentials ?? {});
    fs.writeFileSync(credentialsFile,
      'version: 1\nrefs:\n' + seeded.map(([ref, value]) => `  ${ref}: ${value}\n`).join(''), { mode: 0o600 });
  }

  // What a competing CLI process needs to reach this same instance and this
  // same fake: written out because the fake runs with the daemon's sanitized
  // environment, which no longer carries OV_SUPERAGENT_CONFIG or DSH_BIN.
  if (competitor) {
    fs.writeFileSync(path.join(stateDir, 'competitor-plan.json'), `${JSON.stringify({
      cli: CLI_ENTRY,
      route: 'foo_bar_extra',
      models: path.join(home, 'competitor-models.json'),
      env: { HOME: home, OV_SUPERAGENT_CONFIG: config, OV_SUPERAGENT_LANG: 'en', DSH_BIN: script, FAKE_DSH_STATE: stateDir },
    })}\n`);
  }

  return {
    home,
    config,
    env,
    script,
    stateDir,
    statePath,
    agent: (id = 'primary') => ({
      dataDir: path.join(home, 'data', id),
      state: statePath,
    }),
    profilePatch: (id = 'primary') => profilePatchPath(path.join(home, 'data', id)),
    calls: () => readJsonLines(path.join(stateDir, 'calls.jsonl')),
    state: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    stateBytes: () => fs.readFileSync(statePath),
    writeState: (value) => fs.writeFileSync(statePath, `${JSON.stringify(value)}\n`),
    competitor: () => {
      try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'competitor.json'), 'utf8')); }
      catch { return null; }
    },
  };
}

/** One blocking `ovsa dsh model <args>` invocation. */
export function runDshModel(f, args, { env = {}, input = '' } = {}) {
  return spawnSync(process.execPath, [CLI_ENTRY, 'dsh', 'model', ...args], {
    encoding: 'utf8',
    env: { ...f.env, ...env },
    input,
    timeout: 120_000,
  });
}

// The same invocation without blocking this process: a test that answers as the
// instance's daemon owns a loopback server, and `spawnSync` would keep the event
// loop from accepting the CLI's request until it timed out.
export function runDshModelAsync(f, args, { env = {}, input = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, 'dsh', 'model', ...args], {
      env: { ...f.env, ...env },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.once('error', (error) => resolve({ status: null, stdout, stderr: `${stderr}${error.message}` }));
    child.once('exit', (status) => resolve({ status, stdout, stderr }));
    if (input === null) child.stdin.end();
    else child.stdin.end(input);
  });
}

/** Exit status and both streams, as the assertions read it. */
export function output(result) {
  return `${result.stdout}${result.stderr}`;
}
