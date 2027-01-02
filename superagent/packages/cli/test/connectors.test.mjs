// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConnectorProcess, connectorInstances } from '../../daemon/src/connectors/process.mjs';
import { InstanceLock } from '../../daemon/src/lock.mjs';
import { ProcessRegistry } from '../../daemon/src/process-utils.mjs';
import { directoryLinkType, supportsFileModes } from '../../daemon/src/platform/index.mjs';
import { commitConnector, git } from './connector-fixture.mjs';
import { connectorCommand } from '../src/connectors.mjs';
import { loginCommand } from '../src/login.mjs';

const CLI = fileURLToPath(new URL('../bin/ov-superagent.mjs', import.meta.url));
const MANIFEST = { schemaVersion: 1, id: 'demo', runtime: 'node', entry: 'main.mjs', install: 'install.mjs', notice: 'Sends as you.', requires: ['lark'],
  env: { DEMO_TOKEN: { required: true, secret: true }, DEMO_MODE: { default: 'fine' } } };

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-git-connector-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'));
  const env = { ...Object.fromEntries(inherited), HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
    OV_SUPERAGENT_CONFIG: path.join(home, '.ov-superagent', 'config.json') };
  const ran = path.join(home, 'ran');
  const commit = (manifest = MANIFEST, repo = path.join(home, 'repo')) => commitConnector({ repo, env, manifest,
    files: { 'demo/install.mjs': `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(ran)}, process.env.HTTPS_PROXY + '\\n');`, 'outside.mjs': '' } });
  const agent = (id, port) => ({ id, displayName: id, port, model: 'gpt-5', profile: id, dataDir: path.join(home, 'data', id),
    workspace: path.join(home, 'work', id), ovConfig: path.join(home, `${id}.json`) });
  const save = (change = {}) => fs.writeFileSync(env.OV_SUPERAGENT_CONFIG,
    JSON.stringify({ version: 1, defaultInstance: 'bob', env: {}, agents: [{ ...agent('bob', 3738), ...change }, agent('amy', 3739)] }));
  fs.mkdirSync(path.dirname(env.OV_SUPERAGENT_CONFIG));
  save();
  let files = 0;
  const variables = (text) => { const file = path.join(home, `${files += 1}.env`); fs.writeFileSync(file, text, { mode: 0o600 }); return file; };
  const said = [];
  const say = (text) => { said.push(text); };
  const prompter = { info: say, warn: say, success: say, write: say, output: {}, confirm: async () => true,
    spin: () => ({ update() {}, stop() {} }), watchKey: () => ({ stop() {} }),
    scan: () => assert.fail('no code is expected') };
  const run = (...args) => connectorCommand(args, { prompter, env });
  return { home, env, ran, commit, save, variables, said, prompter, run,
    agent: (id) => JSON.parse(fs.readFileSync(env.OV_SUPERAGENT_CONFIG, 'utf8')).agents.find((item) => item.id === id),
    add: (repo = path.join(home, 'repo')) => run('add', repo, '--yes'),
    on: (id, text) => run('on', 'demo', id, '--variables', variables(text)) };
}

// What the instance's entry runs: the shared version, and its own directory.
const fileOf = ({ dataDir, externalConnectors: [{ variables }] }) => path.join(dataDir, 'connectors', variables);
const running = (agent) => ({ version: agent.externalConnectors[0].cwd, home: path.dirname(fileOf(agent)),
  variables: JSON.parse(fs.readFileSync(fileOf(agent), 'utf8')) });
const seen = (agent) => JSON.parse(fs.readFileSync(path.join(running(agent).home, 'state', 'seen.json'), 'utf8'));

test('add installs for the machine, and on gives one instance a channel that sees only its own variables', (t) => {
  const f = fixture(t);
  const commit = f.commit();
  // An upgrade replaces the release behind `current`, and its Node with it.
  const current = path.join(f.home, '.ov-superagent', 'current');
  fs.symlinkSync(path.dirname(fs.realpathSync(process.execPath)), current, directoryLinkType);
  const cli = (...args) => {
    const run = spawnSync(process.execPath, [CLI, '--lang', 'en', 'connector', ...args], { encoding: 'utf8',
      env: { ...f.env, OTHER_CHANNEL_KEY: 'secret', HTTPS_PROXY: 'http://127.0.0.1:9', OV_SUPERAGENT_SEND_TIMEOUT_MS: '5000' } });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const before = [f.agent('bob'), f.agent('amy')];
  cli('add', path.join(f.home, 'repo'), '--yes');
  assert.deepEqual([f.agent('bob'), f.agent('amy')], before);
  assert.equal(fs.readFileSync(f.ran, 'utf8'), 'http://127.0.0.1:9\n');

  cli('on', 'demo', 'bob', '--variables', f.variables('DEMO_TOKEN=one\n'));
  assert.deepEqual(f.agent('amy'), before[1]);
  const bob = f.agent('bob');
  assert.deepEqual(bob.connectors, ['lark', 'demo']);
  assert.equal(path.dirname(bob.externalConnectors[0].command), current);
  const { config, ...env } = seen(bob);
  assert.deepEqual(env, { DEMO_TOKEN: 'one', DEMO_MODE: 'fine' });
  assert.deepEqual([config.dataDir, config.sendTimeoutMs], [bob.dataDir, 5000]);
  if (supportsFileModes) assert.equal(fs.statSync(fileOf(bob)).mode & 0o777, 0o600);
  assert.match(cli('list'), new RegExp(`demo {2}on: bob .*${commit.slice(0, 12)}`));
});

test('instances share the code and nothing else, and turning one off keeps what it had', async (t) => {
  const f = fixture(t);
  f.commit();
  await f.add();
  await f.on('bob', 'DEMO_TOKEN=one\n');
  await f.on('amy', 'DEMO_TOKEN=two\n');
  const [bob, amy] = [f.agent('bob'), f.agent('amy')];
  assert.equal(running(bob).version, running(amy).version);
  assert.deepEqual([seen(bob).DEMO_TOKEN, seen(amy).DEMO_TOKEN], ['one', 'two']);

  await f.run('off', 'demo', 'bob');
  assert.deepEqual([f.agent('bob').connectors, f.agent('bob').externalConnectors], [['lark'], undefined]);
  assert.deepEqual(f.agent('amy'), amy);
  await assert.rejects(f.run('remove', 'demo'), /amy/);
  // The saved values are offered, and kept.
  await f.run('on', 'demo', 'bob');
  assert.deepEqual(f.agent('bob').externalConnectors, bob.externalConnectors);
});

test('an update moves the instances that pass their check and leaves the others where they were', async (t) => {
  const f = fixture(t);
  f.commit();
  await f.add();
  await f.on('bob', 'DEMO_TOKEN=one\n');
  // Without a `channel` the first connector is the primary one, so an update keeps the order.
  f.save({ ...f.agent('bob'), connectors: ['lark', 'demo', 'slack'] });
  await f.on('amy', 'DEMO_TOKEN=two\n');
  const [bob, amy] = [f.agent('bob'), f.agent('amy')];
  const before = running(bob);
  // The same commit again installs nothing.
  await f.add();
  assert.equal(fs.readFileSync(f.ran, 'utf8').split('\n').length, 2);
  fs.writeFileSync(path.join(running(amy).home, 'variables.json'), JSON.stringify({ DEMO_TOKEN: 'two', DEMO_MODE: 'broken' }));
  f.commit({ ...MANIFEST, env: { DEMO_MODE: { default: 'fine' } } });
  await f.add();
  // What the new version does not declare stays for the earlier one, which still runs.
  assert.equal(seen(f.agent('bob')).DEMO_TOKEN, undefined);
  assert.notEqual(running(f.agent('bob')).version, running(bob).version);
  assert.deepEqual([running(f.agent('bob')).home, running(f.agent('bob')).variables], [before.home, before.variables]);
  assert.deepEqual(f.agent('bob').connectors, bob.connectors);
  assert.deepEqual(f.agent('amy'), amy);
  assert.ok(fs.existsSync(amy.externalConnectors[0].args[0]));
});

test('a check that fails changes neither the configuration nor the saved variables', async (t) => {
  const f = fixture(t);
  f.commit();
  await f.add();
  await f.on('bob', 'DEMO_TOKEN=one\n');
  const before = f.agent('bob');
  const { variables } = running(before);
  await assert.rejects(f.on('bob', 'DEMO_MODE=broken\n'), /bad value \[REDACTED\]$/);
  await assert.rejects(f.on('bob', 'DEMO_MODE=silent\n'), /exited/);
  assert.deepEqual([f.agent('bob'), running(before).variables], [before, variables]);
  assert.deepEqual(fs.readdirSync(running(before).home).sort(), ['state', 'variables.json']);
  f.save({ ...before, channel: 'demo' });
  await assert.rejects(f.run('off', 'demo', 'bob'), /setup/);
});

test('a connector that is not signed in shows its code, and ovsa login shows it again', async (t) => {
  const f = fixture(t);
  f.commit({ ...MANIFEST, login: 'login.mjs' });
  await f.add();
  const codes = [];
  f.prompter.scan = ({ url, where }) => { codes.push([url, where]); return { say: (text) => f.said.push(text), stop() {} }; };
  await f.on('bob', 'DEMO_TOKEN=o/\tn\\\\e\nDEMO_MODE=login\n');
  assert.deepEqual(codes, [['https://example.com/scan', 'Demo']]);
  assert.ok(f.said.includes('scanned with [REDACTED]'));
  assert.ok(f.said.includes('INFO {"value":"[REDACTED]"}'));
  assert.ok(f.said.includes('{"body":"{\\"value\\":\\"[REDACTED]\\"}"}'));
  const login = path.join(running(f.agent('bob')).home, 'state', 'login');
  assert.equal(fs.readFileSync(login, 'utf8'), 'o/\tn\\\\e');
  // Signed in already, so turning it on once more shows no code.
  await f.run('off', 'demo', 'bob');
  await f.run('on', 'demo', 'bob');
  assert.equal(codes.length, 1);

  fs.rmSync(login);
  assert.equal(await loginCommand(['demo', 'bob'], { prompter: f.prompter, env: f.env }), 0);
  assert.equal(codes.length, 2);
  assert.ok(fs.existsSync(login));
  await assert.rejects(loginCommand(['demo', 'amy'], { prompter: f.prompter, env: f.env }), /amy/);
});

test('nothing of the repository runs before the owner agrees', async (t) => {
  const f = fixture(t);
  const commit = f.commit();
  f.prompter.confirm = async () => false;
  assert.equal(await f.run('add', path.join(f.home, 'repo')), 1);
  assert.ok(f.said.some((text) => text.includes(commit)));
  assert.ok(f.said.some((text) => text.includes(MANIFEST.notice)));
  assert.equal(fs.existsSync(f.ran), false);
  await assert.rejects(f.run('on', 'demo', 'bob'), /connector add/);
});

test('the same id from another repository needs the first one removed, and does not get its login', async (t) => {
  const f = fixture(t);
  f.commit({ ...MANIFEST, login: 'login.mjs' });
  await f.add();
  const codes = [];
  f.prompter.scan = ({ url }) => { codes.push(url); return { say() {}, stop() {} }; };
  await f.on('bob', 'DEMO_TOKEN=one\nDEMO_MODE=login\n');
  const first = running(f.agent('bob')).home;
  const repo = path.join(f.home, 'other');
  f.commit({ ...MANIFEST, login: 'login.mjs' }, repo);
  await assert.rejects(f.add(repo), /connector remove demo/);
  await f.run('off', 'demo', 'bob');
  await f.run('remove', 'demo');
  await f.add(repo);
  await f.on('bob', 'DEMO_TOKEN=two\nDEMO_MODE=login\n');
  assert.equal(codes.length, 2);
  assert.notEqual(running(f.agent('bob')).home, first);
  assert.equal(fs.readFileSync(path.join(first, 'state', 'login'), 'utf8'), 'one');
});

test('a copied instance does not run with the variables and login of the first', async (t) => {
  const f = fixture(t);
  f.commit();
  await f.add();
  await f.on('bob', 'DEMO_TOKEN=one\n');
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const start = async (id) => {
    const config = { connectors: ['demo'], externalConnectors: f.agent('bob').externalConnectors, dataDir: path.join(f.home, 'data', id), maxEventBytes: 1e6 };
    const connector = new ConnectorProcess(connectorInstances(config)[0], config, new ProcessRegistry(logger), logger);
    try { await connector.preflight(); } finally { await connector.stop(); }
  };
  await start('bob');
  await assert.rejects(start('amy'), /ovsa connector on/);

  // Which then sets it up, login included.
  const copy = JSON.parse(fs.readFileSync(f.env.OV_SUPERAGENT_CONFIG, 'utf8'));
  Object.assign(copy.agents[1], { connectors: ['lark', 'demo'], externalConnectors: copy.agents[0].externalConnectors });
  fs.writeFileSync(f.env.OV_SUPERAGENT_CONFIG, JSON.stringify(copy));
  // An update does not: it would wait for a scan nobody expects.
  f.commit({ ...MANIFEST, login: 'login.mjs', env: { DEMO_TOKEN: {}, DEMO_MODE: { default: 'login' } } });
  let scans = 0;
  f.prompter.scan = () => { scans += 1; return { say() {}, stop() {} }; };
  await f.add();
  assert.equal(scans, 0);
  assert.match(f.said.find((text) => text.startsWith('amy')), /connector on demo amy/);
  await f.on('amy', 'DEMO_TOKEN=two\nDEMO_MODE=login\n');
  assert.equal(fs.readFileSync(path.join(running(f.agent('amy')).home, 'state', 'login'), 'utf8'), 'two');
});

test('remove waits for a running instance to be restarted, and takes a broken install too', async (t) => {
  const f = fixture(t);
  f.commit();
  await f.add();
  let connectors = { lark: 'up', demo: 'up' };
  const daemon = http.createServer((_request, response) => response.end(JSON.stringify({ connectors })));
  await new Promise((resolve) => { daemon.listen(0, '127.0.0.1', resolve); });
  t.after(() => daemon.close());
  f.save({ port: daemon.address().port, channelNames: { demo: 'Old name' } });
  await f.on('bob', 'DEMO_TOKEN=one\n');
  const lock = new InstanceLock(path.join(f.home, 'data', 'bob', 'daemon.lock'));
  lock.acquire();
  t.after(() => lock.release());
  await f.run('off', 'demo', 'bob');
  assert.equal(f.agent('bob').channelNames, undefined);
  await assert.rejects(f.run('remove', 'demo'), /restart bob/);
  // A daemon that is starting has read its configuration and cannot answer yet.
  connectors = undefined;
  await assert.rejects(f.run('remove', 'demo'), /restart bob/);
  connectors = { lark: 'up' };
  const home = path.join(f.home, '.ov-superagent', 'connectors', 'demo');
  const { version } = JSON.parse(fs.readFileSync(path.join(home, 'installed.json'), 'utf8'));
  fs.rmSync(path.join(home, version, 'src', 'main.mjs'));
  await f.run('list');
  assert.match(f.said.at(-1), /not completely installed|安装不完整/);
  await assert.rejects(f.run('on', 'demo', 'bob'), /connector add/);
  await f.run('remove', 'demo');
  assert.equal(fs.existsSync(home), false);
});

test('what cannot be installed or turned on is refused before any of it runs', async (t) => {
  const f = fixture(t);
  for (const change of [{ entry: '../outside.mjs' }, { runtime: 'bash' }, { extra: 1 }, { env: { PATH: {} } }, { env: { PYTHONUTF8: {} } },
    { env: { DEMO_TOKEN: { secret: 'yes' } } }, { env: { DEMO_TOKEN: { secret: true, default: 'x' } } }, { requires: ['demo'] },
    ...['email-work', 'lark', 'timer', '../demo', ['demo'], undefined].map((id) => ({ id }))]) {
    f.commit({ ...MANIFEST, ...change });
    await assert.rejects(f.add(), /ovsa\.connector\.json/, JSON.stringify(change));
  }
  for (const repo of ['HTTPS://token@example.com/x', 'https://example.com/x?token=1', 'ssh://git:pw@example.com/x', 'ext::sh']) {
    await assert.rejects(f.add(repo), /credential|密钥/, repo);
  }
  // The manifest is read before the owner agrees, so a link is not followed.
  f.commit();
  const repo = path.join(f.home, 'linked');
  f.commit(MANIFEST, repo);
  fs.rmSync(path.join(repo, 'demo', 'ovsa.connector.json'));
  fs.symlinkSync(path.join(f.home, 'repo', 'demo', 'ovsa.connector.json'), path.join(repo, 'demo', 'ovsa.connector.json'));
  git(repo, f.env, 'commit', '-qam', 'x');
  await assert.rejects(f.add(repo), /64 KiB/);
  // Nor is one that leads out of the connector, where the prompt would go to the model.
  const leaky = path.join(f.home, 'leaky');
  f.commit({ ...MANIFEST, prompt: 'prompt.md' }, leaky);
  const prompt = path.join(leaky, 'demo', 'prompt.md');
  for (const target of [f.env.OV_SUPERAGENT_CONFIG, '../outside.mjs']) {
    fs.rmSync(prompt, { force: true });
    fs.symlinkSync(target, prompt);
    git(leaky, f.env, 'add', '-A');
    git(leaky, f.env, 'commit', '-qm', 'x');
    await assert.rejects(f.add(leaky), /: prompt$|：prompt$/);
  }
  assert.equal(fs.existsSync(f.ran), false);

  f.commit({ ...MANIFEST, requires: ['slack'] });
  await f.add();
  await assert.rejects(f.on('bob', 'DEMO_TOKEN=one\n'), /Slack/);
  f.commit();
  await f.add();
  await assert.rejects(f.on('bob', 'sk-hunter2'), (error) => /(?:Line|第) 1 /.test(error.message) && !/hunter/.test(error.message));
  f.save({ connectors: ['lark', 'demo'], externalConnectors: [{ id: 'demo', command: process.execPath }] });
  await assert.rejects(f.on('bob', 'DEMO_TOKEN=one\n'), /config\.json/);
});
