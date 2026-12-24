// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the managed DSH install (SPEC §5.7): which binary a layout
// resolves to, how a stale fixed tree is replaced without stranding a versioned
// install, that a failed or busy swap leaves the old tree untouched, and which
// binary `check:dsh` tests. No npm runs and no DSH process starts.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dshInstallRoot, managedDshBin, versions } from '../../../managed-dsh.cjs';
import { installManagedDsh } from '../../console/src/downloader/dsh.mjs';
import { resolveCheckDshBin } from '../scripts/dsh-check-bin.mjs';
import { checkProperty } from './fixtures/dsh-property-gen.mjs';

const version = versions[0].version;
const realRename = fs.renameSync;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-managed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  return {
    root,
    // A fresh HOME per case: no case sees another's install tree.
    env: () => {
      sequence += 1;
      const home = path.join(root, `home-${sequence}`);
      fs.mkdirSync(home, { recursive: true });
      return { HOME: home, USERPROFILE: home, PATH: '', DSH_BIN: '/desktop/dsh' };
    },
  };
}

function packageAt(root, actualVersion = version, { withBin = true } = {}) {
  const pkg = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(path.join(pkg, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: actualVersion }));
  if (withBin) fs.writeFileSync(path.join(pkg, 'lib', 'bin.js'), '');
}

const LAYOUTS = ['absent', 'matching', 'stale', 'incomplete'];

function layoutAt(root, layout) {
  if (layout === 'absent') return;
  if (layout === 'matching') packageAt(root, version);
  else if (layout === 'stale') packageAt(root, '0.2.2-rc.5');
  else packageAt(root, version, { withBin: false });
}

test('property: managedDshBin resolves the pinned version through either layout', async (t) => {
  const { env } = fixture(t);
  await checkProperty({
    name: 'managed dsh resolution',
    seed: 0x4d500000,
    runs: 40,
    gen: (rng) => ({
      fixed: rng.pick(LAYOUTS),
      versioned: rng.pick(['absent', 'matching', 'stale']),
    }),
    shrink: (input) => [
      { fixed: 'absent', versioned: 'absent' },
      { fixed: 'stale', versioned: 'absent' },
      { fixed: 'stale', versioned: 'matching' },
    ],
    async check({ fixed, versioned }) {
      const home = env();
      const root = dshInstallRoot(version, home);
      layoutAt(root, fixed);
      if (versioned !== 'absent') layoutAt(path.join(root, version), versioned);

      const fixedBin = path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      const versionedBin = path.join(root, version, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      const fixedUsable = fixed === 'matching';
      const versionedUsable = versioned === 'matching';

      if (fixedUsable) {
        assert.equal(managedDshBin(version, home), fixedBin,
          'a matching fixed install is the binary, whatever the versioned tree holds');
      } else if (fixed === 'stale') {
        if (versionedUsable) {
          assert.equal(managedDshBin(version, home), versionedBin,
            'a stale fixed tree falls back to a matching versioned install');
        } else {
          assert.throws(() => managedDshBin(version, home), /version mismatch|not installed|incomplete/);
        }
      } else {
        // Fixed absent or incomplete: the versioned layout is the only candidate.
        if (versionedUsable) {
          assert.equal(managedDshBin(version, home), versionedBin);
        } else {
          assert.throws(() => managedDshBin(version, home), /version mismatch|not installed|incomplete/);
        }
      }
      // An untested version is refused before any layout is consulted.
      assert.throws(() => managedDshBin('9.9.9', home), /not in this release's tested version list/);
    },
  });
});

test('property: check:dsh resolves a binary in precedence order and never fails on a stale managed tree', async (t) => {
  const { env } = fixture(t);
  await checkProperty({
    name: 'check:dsh resolution',
    seed: 0xc4ec0000,
    runs: 20,
    gen: (rng) => ({
      dshBin: rng.pick([null, '', '/operator/dsh', '/opt/custom/dsh']),
      managed: rng.pick(['ok', 'stale', 'missing']),
    }),
    shrink: (input) => [
      { ...input, dshBin: null, managed: 'ok' },
      { ...input, dshBin: null, managed: 'stale' },
      { ...input, dshBin: '/operator/dsh', managed: 'stale' },
    ],
    async check({ dshBin, managed }) {
      const home = env();
      const envVars = { ...home, ...(dshBin ? { DSH_BIN: dshBin } : {}) };
      delete envVars.DSH_BIN;
      if (dshBin) envVars.DSH_BIN = dshBin;
      else delete envVars.DSH_BIN;
      const managedBin = () => {
        if (managed === 'ok') return '/managed/dsh/bin.js';
        throw new Error('Managed DSH 0.3.0-rc.1 is not installed. Run ovsa setup and select DSH again.');
      };
      const resolved = resolveCheckDshBin({ env: envVars, managed: managedBin });
      if (dshBin) {
        assert.deepEqual(resolved, { bin: dshBin, skipped: null }, 'DSH_BIN wins over everything');
      } else if (managed === 'ok') {
        assert.deepEqual(resolved, { bin: '/managed/dsh/bin.js', skipped: null });
      } else {
        assert.equal(resolved.bin, 'dsh', 'a stale managed tree falls back to PATH dsh');
        assert.match(resolved.skipped, /not installed/, 'the caller is told why it fell back');
      }
    },
  });
});

test('property: an install replaces a stale tree, cleans backups and never loses the old tree on a failed swap', async (t) => {
  const { env } = fixture(t);
  await checkProperty({
    name: 'managed dsh install swap',
    seed: 0x1a570000,
    runs: 16,
    gen: (rng) => ({
      fixed: rng.pick(['absent', 'matching', 'stale', 'incomplete']),
      backups: rng.int(0, 3),
      failure: rng.pick(['none', 'busy', 'install-fail', 'version-wrong', 'probe-fail']),
    }),
    shrink: (input) => [
      { ...input, fixed: 'stale', backups: 0, failure: 'none' },
      { ...input, fixed: 'stale', backups: 1, failure: 'busy' },
      { ...input, fixed: 'matching', backups: 2, failure: 'none' },
    ],
    async check({ fixed, backups, failure }) {
      const home = env();
      const root = dshInstallRoot(version, home);
      layoutAt(root, fixed);
      for (let i = 0; i < backups; i += 1) {
        fs.mkdirSync(path.join(root, `node_modules.replaced-${i}-${i}`), { recursive: true });
      }
      const oldVersion = fixed === 'stale' ? '0.2.2-rc.5' : fixed === 'matching' ? version : null;
      let installs = 0;
      const run = async (_command, args, options) => {
        if (args.includes('install')) {
          installs += 1;
          if (failure === 'install-fail') throw new Error('npm exited 1');
          packageAt(options.cwd, failure === 'version-wrong' ? '0.2.2-rc.5' : version);
        }
        return { stdout: failure === 'version-wrong' ? '0.2.2-rc.5' : version };
      };
      const probe = async () => (failure === 'probe-fail' ? { compatible: false, reason: 'no bridge' } : { compatible: true });
      // Each case patches the seam for its own swap only; cases must not
      // stack patches onto each other.
      fs.renameSync = (from, to) => {
        if (failure === 'busy' && String(to).includes('node_modules.replaced-')) {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        return realRename(from, to);
      };

      try {
        const reusable = fixed === 'matching' && failure === 'none';
        const result = await installManagedDsh({ version, env: home, run, probe });
        assert.equal(result, managedDshBin(version, home), 'a successful install resolves the pinned version');
        assert.equal(installs, reusable ? 0 : 1, 'a verified matching install is reused without npm');
        assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes('.replaced-')), [],
          'no interrupted-replacement backup survives a successful install');
        const installed = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'));
        assert.equal(installed.version, version, 'the fixed tree holds the pinned version');
        // The lock and stage directories are cleaned up on every path.
        assert.equal(fs.existsSync(`${root}.lock`), false, 'the install lock is released');
        assert.deepEqual(fs.readdirSync(path.dirname(root)).filter((name) => name.startsWith(`.${version}-`)), [],
          'no stage directory is left behind');
      } catch (error) {
        assert.notEqual(failure, 'none', `an unexpected install failure: ${error.message}`);
        // Every failure path leaves the lock and stage clean.
        assert.equal(fs.existsSync(`${root}.lock`), false, 'the install lock is released on failure');
        assert.deepEqual(fs.readdirSync(path.dirname(root)).filter((name) => name.startsWith(`.${version}-`)), [],
          'no stage directory is left behind on failure');
        if (failure === 'busy') {
          assert.match(error.message, /running host may be using it \(EBUSY\).*Stop the instances/);
          assert.equal(oldVersion, '0.2.2-rc.5');
          const pkg = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'));
          assert.equal(pkg.version, oldVersion, 'the old tree is untouched when it cannot be moved aside');
        } else {
          assert.ok(['install-fail', 'version-wrong', 'probe-fail'].includes(failure));
          if (oldVersion !== null) {
            // A failed replacement after the old tree was moved aside puts it
            // back; the operator keeps a working install.
            const restored = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'));
            assert.equal(restored.version, oldVersion, 'the old tree survives a failed swap');
          }
        }
      } finally {
        fs.renameSync = realRename;
      }
    },
  });
});
