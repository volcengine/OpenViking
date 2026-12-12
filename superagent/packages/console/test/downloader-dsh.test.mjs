// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { versions, managedDshBin, dshInstallRoot } from '../../../managed-dsh.cjs';
import { installManagedDsh } from '../src/downloader/dsh.mjs';

const version = versions[0].version;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-dsh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env: { HOME: root, USERPROFILE: root, PATH: '', DSH_BIN: '/desktop/dsh' } };
}
function packageAt(root, actualVersion = version) {
  const pkg = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(path.join(pkg, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: actualVersion }));
  fs.writeFileSync(path.join(pkg, 'lib', 'bin.js'), '');
}

test('installation resolves only the selected DSH version, validates, publishes, and reuses without npm', async t => {
  const { env } = fixture(t);
  const calls = [];
  const run = async (command, args, options) => {
    calls.push(args);
    assert.equal(command, process.execPath);
    if (args.includes('install')) {
      assert.ok(args.includes('--ignore-scripts'));
      assert.equal(options.env.DSH_BIN, undefined);
      assert.ok(args.includes('--package-lock=false'));
      packageAt(options.cwd);
    }
    return { stdout: version };
  };
  const probe = async () => ({ compatible: true });
  const bin = await installManagedDsh({ version, env, run, probe });
  assert.equal(bin, managedDshBin(version, env));
  assert.equal(await installManagedDsh({ version, env, run, probe }), bin);
  assert.equal(calls.filter(args => args.includes('install')).length, 1);
  assert.equal(fs.existsSync(path.join(env.HOME, '.dsh')), false);
});

test('replaces a fixed managed install of another version instead of failing', async t => {
  const { env } = fixture(t);
  const root = dshInstallRoot(version, env);
  packageAt(root, '0.2.2-rc.5');
  let installs = 0;
  const run = async (command, args, options) => {
    if (args.includes('install')) {
      installs += 1;
      packageAt(options.cwd);
    }
    return { stdout: version };
  };
  const bin = await installManagedDsh({ version, env, run, probe: async () => ({ compatible: true }) });
  assert.equal(bin, managedDshBin(version, env));
  assert.equal(installs, 1);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'));
  assert.equal(pkg.version, version, 'the stale tree is replaced, not kept');
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes('.replaced-')), [],
    'the replaced tree is removed after the swap');
});

test('resolves a versioned install when the fixed directory holds another version', t => {
  const { env } = fixture(t);
  const root = dshInstallRoot(version, env);
  packageAt(root, '0.2.2-rc.5');
  packageAt(path.join(root, version));
  assert.equal(managedDshBin(version, env),
    path.join(root, version, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
});

test('removes a backup an interrupted replacement left behind', async t => {
  const { env } = fixture(t);
  const root = dshInstallRoot(version, env);
  packageAt(root);
  fs.mkdirSync(path.join(root, 'node_modules.replaced-1-2', 'stale'), { recursive: true });
  const run = async (_command, args) => {
    assert.equal(args.includes('install'), false, 'a verified install is reused');
    return { stdout: version };
  };
  await installManagedDsh({ version, env, run, probe: async () => ({ compatible: true }) });
  assert.equal(fs.existsSync(path.join(root, 'node_modules.replaced-1-2')), false);
});

test('explains a replacement blocked by a running host instead of a bare EPERM', async t => {
  const { env } = fixture(t);
  const root = dshInstallRoot(version, env);
  packageAt(root, '0.2.2-rc.5');
  const run = async (_command, args, options) => {
    if (args.includes('install')) packageAt(options.cwd);
    return { stdout: version };
  };
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).includes('node_modules.replaced-')) {
      throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
    }
    return rename(from, to);
  };
  t.after(() => { fs.renameSync = rename; });
  await assert.rejects(installManagedDsh({ version, env, run, probe: async () => ({ compatible: true }) }),
    /running host may be using it \(EBUSY\).*Stop the instances/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version,
    '0.2.2-rc.5', 'the old tree is untouched when it cannot be moved aside');
});
