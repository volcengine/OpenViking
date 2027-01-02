// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// The DSH helper module: version gate, launch command, private environment, profile migration.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { versions } from '../../../managed-dsh.cjs';
import { supportsFileModes } from '../src/platform/index.mjs';
import {
  DSH_CONTROL_METHODS, DSH_DEFAULT_MODEL, DSH_EFFORTS, DSH_NOT_READY_CODE, DSH_SESSION_METHODS, DSH_TESTED,
  assertDshNodeVersion, assertSupportedDshVersion, compareDshVersions, dshCommand, dshHostSupports,
  dshProfilePatchHash, dshProfilePatchPath, dshVersionText, isDshNotReady, isTestedDshVersion,
  migrateDshProfile, parseDshModel, parseDshVersion, prepareDshEnvironment, retryDshNotReady, sanitizeDshEnv,
} from '../src/dsh-runtime.mjs';

function temp(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-dsh-runtime-'));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('DSH semver accepts the minimum and anything newer, and rejects older or malformed releases', () => {
  assert.equal(assertSupportedDshVersion(' 0.3.0-rc.4\n'), '0.3.0-rc.4');
  // No upper bound: a release nobody has tested yet still starts.
  for (const value of ['0.3.0-rc.10', '0.3.0', '0.4.0-alpha.1', '0.4.0-rc.2', '0.3.99+private', '1.0.0']) {
    assert.equal(assertSupportedDshVersion(value), value);
  }
  assert.ok(compareDshVersions('0.2.2-rc.1', '0.2.2-alpha.11') > 0);
  assert.ok(compareDshVersions('0.2.2-rc.1', '0.2.2') < 0);
  assert.ok(compareDshVersions('0.2.2-rc.10', '0.2.2-rc.2') > 0);
  assert.deepEqual(parseDshVersion('0.2.2-alpha.1').prerelease, ['alpha', 1]);
  for (const value of ['0.3.0-rc.3', '0.3.0-alpha.1', '0.2.2-rc.5', '0.2.99', '', 'v0.3.0', '0.3', '0.3.0-01', '0.3.0-rc..1']) {
    assert.throws(() => assertSupportedDshVersion(value));
  }
  assert.throws(() => assertSupportedDshVersion('0.2.2-rc.5'), /requires 0\.3\.0-rc\.4 or newer \(npm i -g @deepseek-ai\/dsh\)/);
  const { engines, peerDependencies } = JSON.parse(fs.readFileSync(new URL('../../dsh-plugin/package.json', import.meta.url), 'utf8'));
  assert.deepEqual([engines.dsh, peerDependencies['@deepseek-ai/dsh']], ['>=0.3.0-rc.4', '>=0.3.0-rc.4'], 'the plugin declares the same minimum');
});

test('DSH tested releases are the ones the live suites passed on, and what the console installs is one', () => {
  for (const value of DSH_TESTED) assert.equal(isTestedDshVersion(assertSupportedDshVersion(value)), true);
  assert.equal(isTestedDshVersion(' 0.3.0-rc.4\n'), true);
  assert.equal(isTestedDshVersion('0.3.0'), false);
  assert.equal(isTestedDshVersion(''), false);
  for (const { version } of versions.filter(row => !row.retired)) assert.ok(isTestedDshVersion(version), version);
});

test('DSH version text falls back to a 0.x release on stderr, never to part of another number', () => {
  assert.equal(dshVersionText('0.2.3-alpha.4\n', 'ignored 0.2.2-rc.5'), '0.2.3-alpha.4');
  assert.equal(dshVersionText('', 'dsh 0.3.0-rc.4\n'), '0.3.0-rc.4');
  assert.equal(dshVersionText('', 'launcher 0.2.2-rc.5 (node 24.22.3)\n'), '0.2.2-rc.5');
  assert.equal(dshVersionText('', 'Chrome/130.0.6723.58 Electron/33.2.1\n'), '');
  assert.equal(dshVersionText('', 'no version here\n'), '');
});

test('DSH model parser preserves explicit provider routes', () => {
  assert.deepEqual(parseDshModel('deepseek-flash'), { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.deepEqual(parseDshModel('deepseek/deepseek-chat'), { provider: 'deepseek', model: 'deepseek-chat' });
  assert.deepEqual(parseDshModel(''), { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.throws(() => parseDshModel('provider/'), /provider\/model/);
  // The fallback route stays the built-in one: operator routes are DSH's own
  // settings document, so this process never lists them itself.
  assert.equal(DSH_DEFAULT_MODEL, 'deepseek-official/deepseek-flash');
  assert.deepEqual(parseDshModel(DSH_DEFAULT_MODEL), { provider: 'deepseek-official', model: 'deepseek-flash' });
  // The effort set is the union DSH understands, not a per-model subset.
  assert.deepEqual([...DSH_EFFORTS], ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('DSH Node gate reports the daemon interpreter', () => {
  assert.equal(assertDshNodeVersion('24.9.0'), '24.9.0');
  assert.equal(assertDshNodeVersion('25.0.0'), '25.0.0');
  assert.throws(() => assertDshNodeVersion('22.19.0'), /dsh requires Node >= 24\.9 \(daemon runs 22\.19\.0\)/);
});

test('the model settings document is DSH home profiles/sdk-preset/cordis.patch.yml', t => {
  const dataDir = temp(t);
  const expected = path.join(dataDir, 'dsh', 'home', 'profiles', 'sdk-preset', 'cordis.patch.yml');
  assert.equal(dshProfilePatchPath({ dataDir }), expected);
  // It is DSH's own file: the daemon names it but never creates or writes it.
  assert.equal(fs.existsSync(expected), false);
  assert.equal(dshProfilePatchHash({ dataDir }), null);
  assert.throws(() => dshProfilePatchPath({}), /dataDir/);

  fs.mkdirSync(path.dirname(expected), { recursive: true });
  fs.writeFileSync(expected, '- id: llm-pi-ai\n  config:\n    providers:\n');
  const hash = dshProfilePatchHash({ dataDir });
  assert.match(hash, /^[0-9a-f]{64}$/);
  // Content, never mtime: a touched-but-identical document keeps its hash.
  const before = fs.statSync(expected).mtimeMs;
  fs.utimesSync(expected, before / 1000 + 5, before / 1000 + 5);
  assert.equal(dshProfilePatchHash({ dataDir }), hash);
  fs.writeFileSync(expected, '- id: llm-pi-ai\n  config:\n    providers: {}\n');
  assert.notEqual(dshProfilePatchHash({ dataDir }), hash);
});

test('private DSH environment removes inherited DSH settings and pins Node', t => {
  const root = temp(t);
  // The host's own PATH delimiter: `;` on Windows, `:` elsewhere.
  const inheritedPath = ['/bin', '/usr/bin'].join(path.delimiter);
  const env = sanitizeDshEnv({
    PATH: inheritedPath, DSH_HOME: '/other', DSH_PROFILE: 'web',
    DEEPSEEK_API_KEY: 'not-printed', OV_SUPERAGENT_INSTANCE_ID: 'do-not-inherit',
  }, { dataDir: root, execPath: '/node24/bin/node', actions: { socketPath: '/tmp/actions.sock', authority: 'token' } });
  assert.equal(env.DSH_HOME, path.join(root, 'dsh', 'home'));
  assert.equal(env.DSH_AGENTS_HOME, path.join(root, 'dsh', 'agents'));
  assert.equal(env.DSH_PERMISSION_MODE, 'danger-full-access');
  assert.equal(env.DSH_TELEMETRY_DISABLED, '1');
  assert.equal(env.DSH_PROFILE, undefined);
  assert.equal(env.DEEPSEEK_API_KEY, 'not-printed');
  assert.equal(env.OV_SUPERAGENT_INSTANCE_ID, undefined);
  assert.equal(env.PATH, ['/node24/bin', '/bin', '/usr/bin'].join(path.delimiter));
  for (const directory of Object.values(prepareDshEnvironment(root))) {
    if (typeof directory !== 'string') continue;
    if (supportsFileModes) assert.equal(fs.statSync(directory).mode & 0o077, 0);
  }
  assert.throws(() => sanitizeDshEnv({}, {}), /dataDir/);
});

test('shared DSH environment uses host homes without creating or chmodding them', t => {
  const root = temp(t);
  const homeDir = path.join(root, 'host-home');
  const env = sanitizeDshEnv({ HOME: homeDir, PATH: '/bin' }, {
    dataDir: path.join(root, 'data'), dshHomeMode: 'shared', execPath: '/node24/bin/node',
  });
  assert.equal(env.DSH_HOME, path.join(homeDir, '.dsh'));
  assert.equal(env.DSH_AGENTS_HOME, path.join(homeDir, '.agents'));
  assert.equal(fs.existsSync(homeDir), false);
  assert.equal(fs.existsSync(path.join(root, 'data', 'dsh', 'home')), false);
  assert.equal(fs.existsSync(path.join(root, 'data', 'dsh', 'agents')), false);
  assert.equal(dshProfilePatchPath({ dataDir: path.join(root, 'data'), dshHomeMode: 'shared', homeDir }),
    path.join(homeDir, '.dsh', 'profiles', 'sdk-preset', 'cordis.patch.yml'));
});

test('the host runs on the preset profile with the plugin\'s own patch, which leaves model routes to DSH', () => {
  const { command, args } = dshCommand({ bin: '/dsh' });
  assert.equal(command, '/dsh');
  assert.deepEqual(args.slice(0, 3), ['--profile', 'sdk-preset', '--patch']);
  const rows = parse(fs.readFileSync(args[3], 'utf8'));
  const row = id => rows.find(entry => entry.id === id);
  // A reload would drop every session of the host.
  for (const id of ['hmr', 'sdk-jsonrpc-server', 'schedule', 'skill-filesystem']) assert.equal(row(id).disabled, true, id);
  assert.equal(row('agent-preset-registry').config.default, 'ovsa-router');
  // A patch entry would make settings.mutate answer SETTINGS_OVERRIDDEN.
  assert.equal(row('llm-pi-ai'), undefined);
  const [plugin, guard] = rows.find(entry => entry.insert).insert;
  assert.equal(plugin.id, 'ovsa-host');
  const fileOf = entry => path.resolve(path.dirname(args[3]), entry.name);
  assert.ok(fs.existsSync(fileOf(plugin)));
  // DSH refuses a plugin by the package it is in. The guard is for when the
  // host plugin is refused, so it is in a package that asks for no release.
  assert.equal(guard.id, 'ovsa-stdin-guard');
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(fileOf(guard)), 'package.json'), 'utf8'));
  assert.deepEqual([manifest.engines, manifest.peerDependencies], [undefined, undefined]);
});

const ROUTES = [{ id: 'llm-pi-ai', config: { providers: { mine: { apiKeyEnv: 'MINE' } } } }];

function migration(t, { mode = 'isolated' } = {}) {
  const root = temp(t);
  const options = { dataDir: path.join(root, 'data'), dshHomeMode: mode, homeDir: root };
  fs.mkdirSync(path.join(options.dataDir, 'dsh'), { recursive: true, mode: 0o700 });
  const target = dshProfilePatchPath(options);
  const former = path.join(target, '..', '..', 'sdk', 'cordis.patch.yml');
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, text); };
  return { options, target, former, write, rows: () => parse(fs.readFileSync(target, 'utf8')) };
}

test('an instance keeps its model routes when the host moves to the preset profile, once', t => {
  const { options, target, former, write } = migration(t);
  assert.equal(migrateDshProfile(options), false, 'a new instance has nothing to carry over');
  const document = `# mine\n${JSON.stringify([...ROUTES, { id: 'llm-deepseek', config: { baseURL: 'http://x' } }])}\n`;
  write(former, document);
  // Whoever starts DSH, or reads the hash its reload is decided on, sees it.
  prepareDshEnvironment(options.dataDir);
  assert.equal(fs.readFileSync(target, 'utf8'), document);
  if (supportsFileModes) assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(former, 'utf8'), document, 'the former document is the backup');
  // Routes the owner removed since do not come back.
  fs.writeFileSync(target, '[]\n');
  assert.equal(migrateDshProfile(options), false);
  assert.equal(fs.readFileSync(target, 'utf8'), '[]\n');
});

test('settings the preset profile has already are kept, and only missing model routes join them', t => {
  const own = migration(t);
  own.write(own.former, JSON.stringify([{ id: 'other' }, ...ROUTES]));
  own.write(own.target, '# kept\n- id: web\n  config:\n    fetchProvider: !!js "process.env.X"\n');
  assert.equal(migrateDshProfile(own.options), true);
  const text = fs.readFileSync(own.target, 'utf8');
  assert.match(text, /# kept/);
  assert.match(text, /!!js "process\.env\.X"/);
  assert.match(text, /llm-pi-ai/);
  assert.doesNotMatch(text, /other/);

  const configured = migration(t);
  const theirs = JSON.stringify([{ id: 'llm-pi-ai', config: { providers: {} } }]);
  configured.write(configured.former, JSON.stringify(ROUTES));
  configured.write(configured.target, theirs);
  assert.equal(migrateDshProfile(configured.options), false);
  assert.equal(fs.readFileSync(configured.target, 'utf8'), theirs);

  // One that cannot be read is the owner's to repair, not to replace.
  const broken = migration(t);
  broken.write(broken.former, JSON.stringify(ROUTES));
  broken.write(broken.target, '- id: [unclosed\n');
  assert.equal(migrateDshProfile(broken.options), false);
  assert.equal(fs.readFileSync(broken.target, 'utf8'), '- id: [unclosed\n');
});

test('a home shared with the owner\'s DSH takes the model routes only', t => {
  const { options, former, write, rows } = migration(t, { mode: 'shared' });
  write(former, JSON.stringify([{ id: 'tool-bash', disabled: true }, ...ROUTES]));
  assert.equal(migrateDshProfile(options), true);
  assert.deepEqual(rows(), ROUTES);
});

test('a host is the one this release drives by its protocol, its version and every method the caller uses', () => {
  const hello = (overrides = {}) => ({ protocol: 'superagent-dsh-host', version: 3, methods: [...DSH_SESSION_METHODS], ...overrides });
  assert.equal(dshHostSupports(hello(), DSH_SESSION_METHODS), true);
  // A newer host is compatible; the caller checks for what it uses, not equality.
  assert.equal(dshHostSupports(hello({ version: 4, methods: [...DSH_SESSION_METHODS, 'session/new'] }), DSH_SESSION_METHODS), true);
  assert.equal(dshHostSupports(hello({ version: 2 }), DSH_SESSION_METHODS), false);
  assert.equal(dshHostSupports(hello({ methods: ['session/steer', 'session/cancel'] }), DSH_SESSION_METHODS), false);
  assert.equal(dshHostSupports(hello({ protocol: 'other' }), DSH_SESSION_METHODS), false);
  assert.equal(dshHostSupports(hello({ methods: 'session/steer' }), DSH_SESSION_METHODS), false);
  assert.equal(dshHostSupports(null, DSH_SESSION_METHODS), false);
  // What a session connection offers is never enough to change settings.
  assert.equal(dshHostSupports(hello(), DSH_CONTROL_METHODS), false);
});

test('NOT_READY is the only retried error and it stops at the budget', async () => {
  const notReady = () => Object.assign(new Error('credentials is not ready'), {
    code: DSH_NOT_READY_CODE, data: { code: 'NOT_READY', service: 'credentials' },
  });
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };

  // Three NOT_READY answers then success: backoff 100/200/400.
  let calls = 0;
  const value = await retryDshNotReady(async () => {
    calls += 1;
    if (calls <= 3) throw notReady();
    return 'ok';
  }, { sleep });
  assert.equal(value, 'ok');
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [100, 200, 400]);

  // A real failure costs one attempt and no wait.
  const failures = [];
  await assert.rejects(
    () => retryDshNotReady(async () => {
      failures.push(1);
      throw Object.assign(new Error('boom'), { code: -32603 });
    }, { sleep }),
    (error) => error.code === -32603,
  );
  assert.equal(failures.length, 1);

  // A service that never arrives ends at the ceiling instead of hanging.
  let attempts = 0;
  let clock = 0;
  await assert.rejects(
    () => retryDshNotReady(async () => {
      attempts += 1;
      clock += 50;
      throw notReady();
    }, { sleep: async (ms) => { clock += ms; }, now: () => clock, ceilingMs: 1000 }),
    (error) => isDshNotReady(error),
  );
  assert.ok(clock <= 1000, `retried past the ceiling: ${clock}ms`);
});
