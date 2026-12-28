// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RUNTIME_IDS } from '../src/runtime-catalog.mjs';
import { findExecutable, prepareExecutableLookup } from '../src/platform/index.mjs';
import { probeRuntimeAvailability, runtimeAvailability } from '../src/runtime-availability.mjs';

// The bundled runtime is an absolute path inside the install (Pi's bundle entry),
// so the stub matches it by file name; the rest are bare
// commands resolved on PATH, as the platform launcher does.
const BUNDLED = ['cli.js'];

function machine({ commands = ['dsh'], bundled = BUNDLED, env = {} } = {}) {
  return {
    env: { PATH: '/usr/bin', ...env },
    findExecutable: (name) => (commands.includes(name) ? `/opt/bin/${name}` : null),
    exists: (file) => bundled.includes(path.basename(file)),
  };
}

describe('runtime availability', () => {
  it('offers the runtimes that ship with the release on a machine with no agent CLIs', () => {
    const availability = runtimeAvailability({}, machine());

    assert.deepEqual(RUNTIME_IDS.filter((id) => availability[id].available), ['pi', 'dsh']);
    // Every runtime in the catalogue is answered for, so a caller never has to guess.
    assert.deepEqual(Object.keys(availability), [...RUNTIME_IDS]);
  });

  it('counts a runtime whose command is on PATH, logged in or not', () => {
    // No bins configured: the bare command per runtime, as config.mjs sets. Signing in
    // is the runtime's own business: it starts and reports that itself.
    const availability = runtimeAvailability({}, machine({ commands: ['dsh', 'codex', 'claude'] }));
    assert.equal(availability.codex.available, true);
    assert.equal(availability.claude.available, true);
    assert.equal(availability.traex.available, false);
  });

  it('uses the configured command, and does not trust one that is not there', () => {
    // A *_BIN the operator pinned is what the daemon spawns, so it decides.
    assert.equal(runtimeAvailability({ codexBin: 'codex-nightly' }, machine({ commands: ['codex-nightly'] })).codex.available, true);
    assert.equal(runtimeAvailability({ codexBin: 'codex-nightly' }, machine({ commands: ['codex'] })).codex.available, false);
    const absolute = path.join(path.sep, 'opt', 'missing', 'codex');
    assert.equal(runtimeAvailability({ codexBin: absolute }, machine({ commands: ['codex'] })).codex.available, false);
  });

  it('a fresh batch sees file changes on the same PATH and falls back in launch order',
    { skip: process.platform !== 'win32' }, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime 目录 '));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const second = path.join(root, 'other');
      fs.mkdirSync(second);
      const env = { Path: [root, second].join(';'), Pathext: '.EXE;.CMD' };
      const probe = async () => (await probeRuntimeAvailability({}, { env })).agy.available;
      assert.equal(await probe(), false);
      const first = path.join(root, 'agy.CMD');
      fs.writeFileSync(first, '');
      assert.equal(await probe(), true);
      fs.unlinkSync(first);
      assert.equal(await probe(), false);
      fs.writeFileSync(first, '');
      fs.writeFileSync(path.join(second, 'agy.EXE'), '');
      fs.mkdirSync(path.join(root, 'agy.EXE'));
      assert.deepEqual(await probeRuntimeAvailability({}, { env }), runtimeAvailability({}, { env }));
      const open = fs.promises.opendir;
      t.mock.method(fs.promises, 'opendir', async (dir, options) => {
        if (dir === root) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return open(dir, options);
      });
      const lookup = await prepareExecutableLookup(['agy', 'claude', 'codex', 'dsh'], env);
      assert.equal(lookup('agy'), findExecutable('agy', env));
      assert.equal(lookup('agy'), first);
    });

  it('answers unavailable for a bundled runtime the install cannot resolve', () => {
    // A tree without its dependencies does not resolve Pi's entry point;
    // the probe says so instead of failing the whole card.
    const availability = runtimeAvailability({}, machine({ bundled: [] }));
    assert.equal(availability.pi.available, false);
  });
});
