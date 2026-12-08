// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertManagedDshNode, versions, managedDshBin, dshInvocation, dshInstallRoot } from '../../../managed-dsh.cjs';
import { dshBin } from '../src/dsh-model-store.mjs';
import { installManagedDsh, npmForNode } from '../src/dsh-install.mjs';
import { applyDeploymentAgentEnv, loadDeploymentManifest } from '../../../deployment-config.cjs';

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

test('managed binary ignores host DSH; unknown and missing versions fail closed', t => {
  const { env } = fixture(t);
  assert.throws(() => managedDshBin(version, env), /not installed/);
  assert.throws(() => managedDshBin('latest', env), /not in.*tested/);
  packageAt(dshInstallRoot(version, env));
  const bin = dshBin(env, { env: { DSH_BIN: '/host/dsh' } }, { dshVersion: version });
  assert.equal(bin, managedDshBin(version, env));
  assert.deepEqual(dshInvocation(bin, ['--version']), { command: process.execPath, args: [bin, '--version'] });
  packageAt(dshInstallRoot(version, env), '0.0.0');
  assert.throws(() => managedDshBin(version, env), /version mismatch/);
});

test('installation resolves only the selected DSH version, validates, publishes, and reuses without npm', async t => {
  const { env } = fixture(t);
  const calls = [];
  const run = async (command, args, options) => {
    calls.push(args);
    assert.equal(command, process.execPath);
    if (args.includes('install')) {
      assert.ok(args.includes('--ignore-scripts'));
      assert.ok(args.includes('--no-audit'));
      assert.equal(options.env.DSH_BIN, undefined);
      assert.equal(fs.existsSync(dshInstallRoot(version, env)), false);
      assert.ok(args.includes('--package-lock=false'));
      assert.equal(fs.existsSync(path.join(options.cwd, 'package-lock.json')), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.cwd, 'package.json'))).dependencies, { '@deepseek-ai/dsh': version });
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

test('failed install or handshake publishes nothing and allows retry; concurrent install is refused', async t => {
  const { env } = fixture(t);
  const target = dshInstallRoot(version, env);
  await assert.rejects(installManagedDsh({ version, env, run: async () => { throw Error('network'); } }), /Could not download/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(target + '.lock'), false);
  const run = async (_command, args, options) => {
    if (args.includes('install')) packageAt(options.cwd);
    return { stdout: version };
  };
  await assert.rejects(installManagedDsh({ version, env, run, probe: async () => ({ compatible: false, reason: 'fixture' }) }), /SDK check/);
  assert.equal(fs.existsSync(target), false);
  fs.mkdirSync(target + '.lock');
  await assert.rejects(installManagedDsh({ version, env, run }), /being installed/);
  assert.equal(fs.existsSync(target + '.lock'), true);
});

test('instance version overrides shared DSH_BIN without changing the other instance', t => {
  const { root, env } = fixture(t);
  packageAt(dshInstallRoot(version, env));
  const file = path.join(root, 'config.json');
  const manifest = { version: 1, defaultInstance: 'one', env: { DSH_BIN: '/host/dsh' }, agents: ['one', 'two'].map((id, i) => ({
    id, displayName: id, profile: 'cli_' + id, port: 3738 + i, model: 'dsh',
    dataDir: path.join(root, id), workspace: path.join(root, 'workspace', id), ovConfig: path.join(root, id + '.json'),
    ...(i === 0 ? { dshVersion: version } : {}),
  })) };
  fs.writeFileSync(file, JSON.stringify(manifest));
  const deployment = loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: file });
  const first = { ...env, DSH_BIN: '/host/dsh' };
  const second = { ...env, DSH_BIN: '/host/dsh' };
  applyDeploymentAgentEnv(first, deployment, 'one');
  applyDeploymentAgentEnv(second, deployment, 'two');
  assert.equal(first.DSH_BIN, managedDshBin(version, env));
  assert.equal(second.DSH_BIN, '/host/dsh');
  manifest.agents[0].dshVersion = 'latest';
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.throws(() => loadDeploymentManifest({ OV_SUPERAGENT_CONFIG: file }), /tested DSH version/);
});


test('managed DSH pins only rc.5 and rejects alpha', () => {
  assert.deepEqual(versions.map(row => row.version), ['0.2.2-rc.5']);
  assert.throws(() => assertManagedDshNode('0.2.3-alpha.4'), /not in.*tested/);
});

test('npm comes from the executing Node distribution on Unix and Windows', () => {
  assert.equal(npmForNode('/release/node/bin/node'), '/release/node/lib/node_modules/npm/bin/npm-cli.js');
  assert.equal(npmForNode('C:/release/runtime/node.exe'), 'C:/release/runtime/node_modules/npm/bin/npm-cli.js');
  assert.equal(npmForNode('C:\\release\\runtime\\node.exe'), 'C:\\release\\runtime\\node_modules\\npm\\bin\\npm-cli.js');
});

test('Windows ignores a USERPROFILE install when HOME differs', async t => {
  const { createRequire } = await import('node:module');
  const { runInNewContext } = await import('node:vm');
  const windows = await import('../../daemon/src/platform/win32.mjs');
  const require = createRequire(new URL('../../../managed-dsh.cjs', import.meta.url));
  const module = { exports: {} };
  runInNewContext(fs.readFileSync(new URL('../../../managed-dsh.cjs', import.meta.url), 'utf8'), {
    module, process, require: name => name.endsWith('/platform/index.mjs') ? windows : require(name),
  });
  const { root } = fixture(t);
  const env = { HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'profile') };
  const suffix = ['.ov-superagent', 'runtimes', 'dsh'];
  const current = path.join(env.HOME, ...suffix), profile = path.join(env.USERPROFILE, ...suffix);
  packageAt(profile);
  assert.equal(module.exports.dshInstallRoot(version, env), current);
  assert.throws(() => module.exports.managedDshBin(version, env), /not installed/);
  packageAt(current);
  assert.equal(module.exports.dshInstallRoot(version, env), current);
  assert.equal(module.exports.managedDshBin(version, env), path.join(current, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
});

test('fixed directory replaces version selection and preserves a legacy install during preparation', async t => {
  const { env } = fixture(t);
  const target = dshInstallRoot(version, env);
  assert.equal(target, path.join(env.HOME, '.ov-superagent', 'runtimes', 'dsh'));
  const legacy = path.join(target, version);
  packageAt(legacy);
  const oldBin = managedDshBin(version, env);
  assert.ok(oldBin.startsWith(legacy + path.sep));
  const run = async (_command, args, options) => {
    if (args.includes('install')) packageAt(options.cwd);
    return { stdout: version };
  };
  await assert.rejects(installManagedDsh({ version, env, run, probe: async () => ({ compatible: false, reason: 'failure' }) }), /SDK check/);
  assert.equal(managedDshBin(version, env), oldBin);
  const bin = await installManagedDsh({ version, env, run, probe: async () => ({ compatible: true }) });
  assert.equal(bin, path.join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  assert.equal(managedDshBin(version, env), bin);
  assert.ok(fs.existsSync(oldBin), 'already running hosts keep their original files');
});
