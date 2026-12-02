// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RUNTIME_IDS } from '../src/runtime-catalog.mjs';
import { runtimeAvailability, runtimeAvailabilitySnapshot } from '../src/runtime-availability.mjs';

// The bundled runtimes are absolute paths inside the install (Pi's bundle entry,
// Durable's host script), so the stub matches them by file name; the rest are bare
// commands resolved on PATH, as the platform launcher does.
const BUNDLED = ['cli.js', 'durable-host.mjs'];

function machine({ commands = ['dsh'], bundled = BUNDLED, key = '', env = {} } = {}) {
  return {
    env: { PATH: '/usr/bin', ...(key ? { ARK_API_KEY: key } : {}), ...env },
    findExecutable: (name) => (commands.includes(name) ? `/opt/bin/${name}` : null),
    exists: (file) => bundled.includes(path.basename(file)),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe('runtime availability', () => {
  it('offers the runtimes that ship with the release on a machine with no agent CLIs', async () => {
    const availability = await runtimeAvailability({}, machine());

    assert.deepEqual(RUNTIME_IDS.filter((id) => availability[id].available), ['pi', 'durable', 'dsh']);
    // Ark is remote: the question is its key, not a command.
    assert.equal(availability.volc.available, false);
    // Every runtime in the catalogue is answered for, so a caller never has to guess.
    assert.deepEqual(Object.keys(availability), [...RUNTIME_IDS]);
  });

  it('counts a runtime whose command is on PATH, logged in or not', async () => {
    // No bins configured: the bare command per runtime, as config.mjs sets. Signing in
    // is the runtime's own business: it starts and reports that itself.
    const availability = await runtimeAvailability({}, machine({ commands: ['dsh', 'codex', 'claude'] }));
    assert.equal(availability.codex.available, true);
    assert.equal(availability.claude.available, true);
    assert.equal(availability.traex.available, false);
  });

  it('offers Ark once its key is configured', async () => {
    assert.equal((await runtimeAvailability({ volcApiKey: 'sk-ark' }, machine())).volc.available, true);
    assert.equal((await runtimeAvailability({}, machine({ key: 'sk-ark' }))).volc.available, true);
  });

  it('uses the configured command, and does not trust one that is not there', async () => {
    // A *_BIN the operator pinned is what the daemon spawns, so it decides.
    const options = machine({ commands: ['codex-nightly'] });
    assert.equal((await runtimeAvailability({ codexBin: 'codex-nightly' }, options)).codex.available, true);
    assert.equal((await runtimeAvailability({ codexBin: 'codex-nightly' }, machine({ commands: ['codex'] }))).codex.available, false);
    const absolute = path.join(path.sep, 'opt', 'missing', 'codex');
    assert.equal((await runtimeAvailability({ codexBin: absolute }, machine({ commands: ['codex'] }))).codex.available, false);
  });

  it('probes the exact OMP launcher, its version and live chat models', async () => {
    const calls = [];
    let at = 1_000;
    const probeOmp = (command, env) => {
      calls.push([command, env]);
      return true;
    };
    const options = {
      ...machine({ bundled: ['omp-launch', 'cli.js', 'durable-host.mjs'] }),
      probeOmp,
      now: () => at,
    };
    const first = await runtimeAvailability({}, options);
    assert.equal(first.omp.available, true);
    assert.equal(calls.length, 1);
    assert.equal(path.basename(calls[0][0]), 'omp-launch');
    assert.deepEqual(calls[0][1], options.env);

    // The completed result is cached for 30 seconds, then refreshed.
    at += 29_999;
    assert.equal((await runtimeAvailability({}, options)).omp.available, true);
    assert.equal(calls.length, 1);
    at += 1;
    assert.equal((await runtimeAvailability({}, options)).omp.available, true);
    assert.equal(calls.length, 2);

    // OMP_BIN is what both the daemon and the probe use, even if it is bare.
    const override = await runtimeAvailability({ ompBin: 'custom-omp' }, {
      ...machine({ commands: ['custom-omp'] }), probeOmp, now: () => at,
    });
    assert.equal(override.omp.available, true);
    assert.equal(calls.length, 3);
    assert.equal(calls.at(-1)[0], 'custom-omp');
  });

  it('shares an in-flight OMP probe and waits for a newly started result', async () => {
    const launcher = path.join(path.sep, 'opt', 'omp');
    const firstProbe = deferred();
    let calls = 0;
    const options = {
      env: { PATH: '/usr/bin' }, exists: () => true, now: () => 1_000,
      probeOmp: () => { calls++; return firstProbe.promise; },
    };
    const first = runtimeAvailability({ ompBin: launcher }, options);
    const second = runtimeAvailability({ ompBin: launcher }, options);
    assert.equal(calls, 0, 'the probe starts after the caller yields');
    await Promise.resolve();
    assert.equal(calls, 1);
    let settled = false;
    void first.then(() => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false);
    firstProbe.resolve(true);
    assert.equal((await first).omp.available, true);
    assert.equal((await second).omp.available, true);
    assert.equal(calls, 1);
  });

  it('snapshot keeps a pending OMP selectable and adopts its completed result', async () => {
    const launcher = path.join(path.sep, 'opt', 'omp');
    const firstProbe = deferred();
    const options = {
      env: { PATH: '/usr/bin' }, exists: () => true, now: () => 1_000,
      probeOmp: () => firstProbe.promise,
    };
    const pending = runtimeAvailability({ ompBin: launcher }, options);
    await Promise.resolve();
    assert.equal(runtimeAvailabilitySnapshot({ ompBin: launcher }, options).omp.available, true);
    firstProbe.resolve(false);
    assert.equal((await pending).omp.available, false);
    assert.equal(runtimeAvailabilitySnapshot({ ompBin: launcher }, options).omp.available, false);
  });

  it('refreshes the OMP probe when launcher-affecting environment changes', async () => {
    const launcher = path.join(path.sep, 'opt', 'omp');
    const calls = [];
    const probeOmp = (command, env) => {
      calls.push([command, env]);
      return env.OMP_TEST_AVAILABLE === 'yes';
    };
    const check = (env) => runtimeAvailability({ ompBin: launcher }, {
      env, exists: () => true, probeOmp, now: () => 1_000,
    });
    const changes = {
      OMP_BINARY: '/opt/omp-binary-b',
      PI_CODING_AGENT_DIR: '/opt/pi-agent-b',
      XDG_CACHE_HOME: '/opt/cache-b',
      HOME: '/home/operator-b',
      PATH: '/opt/bin-b:/usr/bin',
    };

    for (const [name, changed] of Object.entries(changes)) {
      const available = { PATH: '/opt/bin-a:/usr/bin', OMP_TEST_AVAILABLE: 'yes' };
      assert.equal((await check(available)).omp.available, true, `${name}: baseline`);
      assert.equal((await check({ ...available, [name]: changed, OMP_TEST_AVAILABLE: 'no' })).omp.available, false, `${name}: changed environment`);
      assert.equal(calls.length, (Object.keys(changes).indexOf(name) + 1) * 2);
      assert.equal(calls.at(-1)[0], launcher);
      assert.equal(calls.at(-1)[1][name], changed);
    }
  });

  it('retries a failed OMP probe after one second and caches the recovered result', async () => {
    const launcher = path.join(path.sep, 'opt', 'omp');
    let at = 1_000;
    let calls = 0;
    let available = false;
    const options = {
      env: { PATH: '/usr/bin' }, exists: () => true,
      probeOmp: () => { calls++; return available; }, now: () => at,
    };
    const check = async () => (await runtimeAvailability({ ompBin: launcher }, options)).omp.available;
    assert.equal(await check(), false);
    at += 999;
    assert.equal(await check(), false, 'a transient failure is briefly cached');
    assert.equal(calls, 1);
    available = true;
    at += 1;
    assert.equal(await check(), true, 'a recovered launcher is visible again after one second');
    assert.equal(calls, 2);
    at += 29_999;
    assert.equal(await check(), true, 'the recovered success uses the normal 30-second cache');
    assert.equal(calls, 2);
  });

  it('requires an executable OMP launcher and a successful supported probe', async () => {
    const machineOptions = machine();
    let calls = 0;
    const options = { ...machineOptions, probeOmp: () => { calls++; return true; } };
    assert.equal((await runtimeAvailability({}, options)).omp.available, false);
    assert.equal(calls, 0);

    for (const probe of [() => false, () => { throw new Error('unsupported flag'); }]) {
      assert.equal((await runtimeAvailability({ ompBin: path.join(path.sep, 'opt', 'omp') }, {
        ...machineOptions, exists: () => true, probeOmp: probe,
      })).omp.available, false);
    }
  });

  it('rejects a nonexecutable absolute OMP launcher with the default checks', {
    skip: process.platform === 'win32', timeout: 30_000,
  }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-availability-omp-executable-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const launcher = path.join(directory, 'omp-launch');
    fs.writeFileSync(launcher, `#!/bin/sh
if [ "$1" = "--version" ]; then printf '%s\\n' 'omp/19.1.1'; exit 0; fi
if [ "$1" = "-ne" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' '--mode --append-system-prompt --thinking --session-id --session-dir --model --extension rpc'
  exit 0
fi
printf '%s\\n' '{"models":[{"kind":"chat"}]}'
`, { mode: 0o755 });
    fs.chmodSync(launcher, 0o644);

    // The file is present but cannot be spawned: the real default access check
    // must reject it, while an injected check may model another filesystem.
    assert.equal((await runtimeAvailability({ ompBin: launcher }, {
      env: { ...process.env }, now: () => 0,
    })).omp.available, false);
    assert.equal((await runtimeAvailability({ ompBin: launcher }, {
      env: { ...process.env }, exists: () => true, probeOmp: () => true, now: () => 0,
    })).omp.available, true);
  });

  it('does not probe or offer OMP without POSIX shell support', async () => {
    let probes = 0;
    let lookups = 0;
    let ompLookups = 0;
    const availability = await runtimeAvailability({ ompBin: path.join(path.sep, 'opt', 'omp') }, {
      env: { PATH: '/opt/bin' }, supportsShellScripts: false,
      findExecutable: () => { lookups++; return null; },
      exists: (file) => { lookups++; if (path.basename(file) === 'omp') ompLookups++; return true; },
      probeOmp: () => { probes++; return true; },
      now: () => 0,
    });
    assert.equal(availability.omp.available, false);
    assert.equal(probes, 0);
    assert.equal(ompLookups, 0);
  });

  it('accepts only OMP 19.1.1 with a live chat model catalog', {
    skip: process.platform === 'win32', timeout: 30_000,
  }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-availability-omp-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const script = `#!/bin/sh
if [ "$1" = "--version" ]; then printf '%s\\n' "$OMP_TEST_VERSION"; exit 0; fi
if [ "$1" = "-ne" ] && [ "$2" = "--help" ]; then
  printf '%s\\n' '--mode --append-system-prompt --thinking --session-id --session-dir --model --extension rpc'
  exit 0
fi
if [ "$1" != "models" ] || [ "$2" != "--json" ] || [ "$3" != "--no-extensions" ]; then
  printf 'ambient extensions executed\\n' >&2
  exit 1
fi
printf '%s\\n' "$OMP_TEST_MODELS"
`;
    const launcher = path.join(directory, 'omp-launch');
    fs.writeFileSync(launcher, script);
    fs.chmodSync(launcher, 0o755);
    let at = 0;
    const check = async (env) => (await runtimeAvailability({ ompBin: launcher }, {
      env: { ...process.env, ...env }, now: () => (at += 30_000),
    })).omp.available;
    const models = (entries) => JSON.stringify({ models: entries });

    assert.equal(await check({ OMP_TEST_VERSION: 'omp/19.1.1', OMP_TEST_MODELS: models([{ kind: 'chat' }]) }), true);
    assert.equal(await check({ OMP_TEST_VERSION: '19.1.1', OMP_TEST_MODELS: models([{ kind: 'chat' }]) }), true);
    assert.equal(await check({ OMP_TEST_VERSION: 'omp/19.1.2', OMP_TEST_MODELS: models([{ kind: 'chat' }]) }), false);
    assert.equal(await check({ OMP_TEST_VERSION: 'omp/19.1.1\nother', OMP_TEST_MODELS: models([{ kind: 'chat' }]) }), false);
    assert.equal(await check({ OMP_TEST_VERSION: 'omp/19.1.1', OMP_TEST_MODELS: models([]) }), false);
    assert.equal(await check({ OMP_TEST_VERSION: 'omp/19.1.1', OMP_TEST_MODELS: models([{ kind: 'embedding' }]) }), false);
    assert.equal(await check({ OMP_TEST_VERSION: 'omp/19.1.1', OMP_TEST_MODELS: 'not json' }), false);
  });

  it('cancels an in-flight launcher probe with the caller signal', {
    skip: process.platform === 'win32', timeout: 5_000,
  }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-availability-omp-abort-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const started = path.join(directory, 'started');
    const launcher = path.join(directory, 'omp-launch');
    fs.writeFileSync(launcher, `#!/bin/sh
printf started > "$PROBE_STARTED"
exec sleep 30
`, { mode: 0o755 });
    const controller = new AbortController();
    const pending = runtimeAvailability({ ompBin: launcher }, {
      env: { ...process.env, PROBE_STARTED: started }, signal: controller.signal,
    });
    while (!fs.existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    assert.equal((await pending).omp.available, false);
  });

  it('rejects a nonzero model catalogue probe even when stdout is valid', {
    skip: process.platform === 'win32', timeout: 5_000,
  }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-availability-omp-catalog-failed-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const launcher = path.join(directory, 'omp-launch');
    fs.writeFileSync(launcher, `#!/bin/sh
if [ "$1" = "--version" ]; then printf '%s\\n' 'omp/19.1.1'; exit 0; fi
if [ "$1" = "-ne" ]; then printf '%s\\n' '--mode --append-system-prompt --thinking --session-id --session-dir --model --extension rpc'; exit 0; fi
if [ "$1" != "models" ] || [ "$2" != "--json" ] || [ "$3" != "--no-extensions" ]; then exit 9; fi
printf '%s\\n' '{"models":[{"kind":"chat"}]}'
exit 7
`, { mode: 0o755 });
    assert.equal((await runtimeAvailability({ ompBin: launcher }, {
      env: { ...process.env }, now: () => 0,
    })).omp.available, false);
  });

  it('answers unavailable for a bundled runtime the install cannot resolve', async () => {
    // A tree without its dependencies resolves neither Pi's entry point nor Durable's
    // host script; the probe says so instead of failing the whole card.
    const availability = await runtimeAvailability({}, machine({ bundled: [] }));
    assert.equal(availability.pi.available, false);
    assert.equal(availability.durable.available, false);
  });
});
