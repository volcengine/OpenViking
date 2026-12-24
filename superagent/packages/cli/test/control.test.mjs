// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appsFor, lockCommand, pm2StopTimeout, restartCommand, startCommand, statusCommand, stopCommand } from '../src/control.mjs';

import { capabilities } from '../../daemon/src/capabilities.mjs';
import { processIdentity } from '../../daemon/src/lock.mjs';

const windows = process.platform === 'win32';
const TARGETS = JSON.stringify({
  alpha: { app: 'superagent-alpha', readyUrl: 'http://127.0.0.1:3738/ready' },
  beta: { app: 'superagent-beta', readyUrl: 'http://127.0.0.1:3739/ready' },
});

// ~/.ov-superagent with one installed release and a fake pm2 that tracks app state.
function fixture(t, online = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-control-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const release = path.join(home, '.ov-superagent', 'releases', '0.4.0-test');
  fs.mkdirSync(path.join(release, 'packages', 'daemon', 'src'), { recursive: true });
  fs.writeFileSync(path.join(release, 'ecosystem.config.cjs'), 'module.exports = {};\n');
  const script = path.join(release, 'packages', 'daemon', 'src', 'main.mjs');
  fs.writeFileSync(script, '');
  const releaseLink = path.join(home, '.ov-superagent', 'current');
  fs.symlinkSync(release, releaseLink, windows ? 'junction' : 'dir');
  const apps = new Map(online.map((name) => [name, 'online']));
  const execPaths = new Map();
  const savedPaths = new Map();
  const commands = [];
  const timeouts = [];
  const execFileImpl = async (bin, args, execOptions = {}) => {
    commands.push(args.join(' '));
    timeouts.push([args[0], execOptions.timeout]);
    const [verb] = args;
    if (verb === 'jlist') {
      return { stdout: JSON.stringify([...apps].map(([name, status]) => ({ name, pm2_env: { status, pm_exec_path: execPaths.get(name) ?? script, kill_timeout: 30000 } }))) };
    }
    if (verb === 'save') {
      savedPaths.clear();
      for (const name of apps.keys()) savedPaths.set(name, execPaths.get(name) ?? script);
    }
    if (verb === 'start') {
      apps.set(args[3], 'online');
      // PM2 records the script from the ecosystem the entry is registered with;
      // later in-place restarts keep that path.
      execPaths.set(args[3], path.join(path.dirname(args[1]), 'packages', 'daemon', 'src', 'main.mjs'));
    }
    if (verb === 'startOrRestart') apps.set(args[3], 'online');
    if (verb === 'stop') apps.set(args[1], 'stopped');
    if (verb === 'delete') { apps.delete(args[1]); execPaths.delete(args[1]); }
    return { stdout: '' };
  };
  const ready = [];
  const fetchImpl = async (url) => { ready.push(url); return { ok: true }; };
  let output = '';
  let errors = '';
  const options = {
    env: { OV_SUPERAGENT_CONSOLE_TARGETS_JSON: TARGETS, HOME: home, USERPROFILE: home }, releaseLink, execFileImpl, fetchImpl,
    pm2Bin: 'pm2', socketPath: path.join(home, '.ov-superagent', 'updater.sock'), readyOptions: { attempts: 1, intervalMs: 1 },
    stdout: { write: (text) => { output += text; } },
    stderr: { write: (text) => { errors += text; } },
  };
  return { options, commands, timeouts, ready, apps, savedPaths, output: () => output, stderr: () => errors };
}

test('a target names one instance, the console, or everything', () => {
  const targets = JSON.parse(TARGETS);
  assert.deepEqual(appsFor('beta', targets).map(({ app }) => app), ['superagent-beta']);
  assert.deepEqual(appsFor(undefined, targets).map(({ app }) => app), ['superagent-alpha', 'superagent-beta', ...(capabilities.console ? ['superagent-console'] : [])]);
  assert.throws(() => appsFor('web', targets), /unknown instance web/);
  assert.throws(() => appsFor('gamma', targets), /unknown instance gamma/);
});

test('start registers every app, then reports readiness; online apps are left alone', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const result = await startCommand(undefined, { ...f.options, socketPath: '/nonexistent.sock' }).catch((error) => error.message);
  // The console never answers on a nonexistent socket; every other app did.
  assert.equal(result, capabilities.console ? 1 : 0);
  assert.deepEqual(f.commands.filter((command) => command.startsWith('start')), [
    `start ${fs.realpathSync(path.join(path.dirname(f.options.releaseLink), 'releases', '0.4.0-test', 'ecosystem.config.cjs'))} --only superagent-beta --update-env`,
    ...(capabilities.console ? [`start ${fs.realpathSync(path.join(path.dirname(f.options.releaseLink), 'releases', '0.4.0-test', 'ecosystem.config.cjs'))} --only superagent-console --update-env`] : []),
  ]);
  assert.match(f.output(), /superagent-alpha 已就绪/);
  assert.deepEqual(f.ready, ['http://127.0.0.1:3738/ready', 'http://127.0.0.1:3739/ready']);
  if (!capabilities.console) assert.equal(f.stderr(), '');
  else assert.match(f.stderr(), /superagent-console: console did not become ready/);
});

test('start reports an online daemon that never becomes ready, without touching it', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const code = await startCommand('alpha', {
    ...f.options, fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(code, 1);
  assert.match(f.stderr(), /superagent-alpha: daemon did not become ready.*503/);
  assert.doesNotMatch(f.output(), /superagent-alpha 已就绪/);
  assert.ok(!f.commands.some((command) => command.startsWith('delete') || command.startsWith('stop')),
    'must not restart/delete an online app');
});

test('start verifies the identity of an already online app before reporting it', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const outside = path.join(path.dirname(f.options.releaseLink), 'unrelated.mjs');
  fs.writeFileSync(outside, '');
  const code = await startCommand('alpha', {
    ...f.options, execFileImpl: async () => ({ stdout: JSON.stringify([{
      name: 'superagent-alpha', pm2_env: { status: 'online', pm_exec_path: outside },
    }]) }),
  });
  assert.equal(code, 1);
  assert.match(f.stderr(), /outside the current release/);
  assert.deepEqual(f.ready, []);
});

test('start checks an already online console socket instead of announcing success', async (t) => {
  const f = fixture(t, ['superagent-console']);
  if (!capabilities.console) {
    await assert.rejects(startCommand('console', f.options), /console is not available on this platform/);
  } else {
    // Readiness is a report now: the socket never answers, so start returns 1.
    const code = await startCommand('console', f.options);
    assert.equal(code, 1);
    assert.match(f.stderr(), /superagent-console: console did not become ready/);
  }
  assert.doesNotMatch(f.output(), /已经在运行/);
});

test('restart replaces a running app in place; stop leaves a stopped app; both save the pm2 list', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  await restartCommand('alpha', f.options);
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ')[0]),
    ['save', 'startOrRestart']);
  await stopCommand('alpha', f.options);
  assert.equal(f.apps.get('superagent-alpha'), 'stopped');
  assert.equal(f.commands.at(-1), 'save');
});

test('starting the console retires the superagent-updater of a release from before the rename', { skip: !capabilities.console }, async (t) => {
  // install.sh moved `current` to this release; the old console still runs
  // under its old name and holds the socket.
  const restart = fixture(t, ['superagent-updater']);
  await assert.rejects(restartCommand('console', restart.options), /console did not become ready/);
  const verbs = (f) => f.commands.filter((command) => !command.startsWith('jlist'));
  assert.equal(verbs(restart)[0], 'delete superagent-updater');
  assert.equal(verbs(restart)[1], 'save');
  assert.match(verbs(restart)[2], /^start .* --only superagent-console --update-env$/);
  assert.equal(restart.apps.has('superagent-updater'), false);

  const start = fixture(t, ['superagent-updater']);
  await startCommand(undefined, start.options);
  assert.equal(verbs(start)[0], 'delete superagent-updater');
  assert.equal(start.apps.has('superagent-updater'), false);

  // Only a console start touches it.
  const instance = fixture(t, ['superagent-updater', 'superagent-alpha']);
  await restartCommand('alpha', instance.options);
  assert.equal(instance.apps.get('superagent-updater'), 'online');
  assert.ok(!instance.commands.includes('delete superagent-updater'));
});

// The report's own case: the session that runs `restart primary` is a child of
// superagent-primary, so the deleting process dies with the app. Deleting first
// is what leaves the PM2 entry gone; a restart must never delete it (#8171).
test('restart never deletes the app it restarts, even when the caller lives inside it', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  let deletedBeforeRestart = false;
  const base = f.options.execFileImpl;
  f.options.execFileImpl = async (bin, args, execOptions) => {
    if (args[0] === 'delete') deletedBeforeRestart = true;
    return base(bin, args, execOptions);
  };
  await restartCommand('alpha', { ...f.options, readyOptions: { attempts: 2, intervalMs: 1 } });
  assert.equal(deletedBeforeRestart, false, 'the entry must stay registered while it restarts');
  assert.ok(f.apps.has('superagent-alpha'), 'the app is still registered after the restart');
  const restart = f.commands.find((command) => command.startsWith('startOrRestart'));
  assert.match(restart, /--only superagent-alpha --update-env$/);
  assert.ok(f.commands.indexOf('save') < f.commands.indexOf(restart), 'the list is saved before the bounce');
});

// PM2 keeps the script path an entry was first registered with: `startOrRestart`
// refreshes only the environment of the existing entry. Once the current link
// moves, restarting in place would bring the app back on the previous release's
// script and `waitUntilOnline` rejects the result, so that one case re-registers.
test('restart re-registers an app whose recorded script sits outside the current release', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const release = path.join(path.dirname(f.options.releaseLink), 'releases', '0.5.0-test');
  fs.mkdirSync(path.join(release, 'packages', 'daemon', 'src'), { recursive: true });
  fs.writeFileSync(path.join(release, 'ecosystem.config.cjs'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(release, 'packages', 'daemon', 'src', 'main.mjs'), '');
  fs.rmSync(f.options.releaseLink);
  fs.symlinkSync(release, f.options.releaseLink, windows ? 'junction' : 'dir');

  await restartCommand('alpha', { ...f.options, readyOptions: { attempts: 2, intervalMs: 1 } });
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ')[0]),
    ['save', 'delete', 'start', 'save']);
  assert.equal(f.savedPaths.get('superagent-alpha'), fs.realpathSync(path.join(release, 'packages', 'daemon', 'src', 'main.mjs')));
  assert.match(f.commands.find((command) => command.startsWith('start ')), new RegExp(`^start ${fs.realpathSync(path.join(release, 'ecosystem.config.cjs'))} --only superagent-alpha --update-env$`));
  assert.ok(f.apps.has('superagent-alpha'), 'the app is registered again on the new release');
});

test('restart saves a newly registered app for pm2 resurrect', async (t) => {
  const f = fixture(t);
  await restartCommand('alpha', f.options);
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ')[0]),
    ['save', 'start', 'save']);
  assert.equal(f.savedPaths.get('superagent-alpha'), fs.realpathSync(path.join(f.options.releaseLink, 'packages', 'daemon', 'src', 'main.mjs')));
});

test('restart and stop wait longer than the app kill_timeout', async (t) => {
  assert.equal(pm2StopTimeout({ pm2_env: { kill_timeout: 30000 } }), 60_000);
  assert.equal(pm2StopTimeout({ pm2_env: { kill_timeout: 5000 } }), 35_000);
  assert.equal(pm2StopTimeout(undefined), 60_000);
  const f = fixture(t, ['superagent-alpha']);
  await restartCommand('alpha', { ...f.options, readyOptions: { attempts: 2, intervalMs: 1 } });
  await stopCommand('alpha', f.options);
  for (const verb of ['startOrRestart', 'stop']) {
    const [, timeout] = f.timeouts.find(([v]) => v === verb);
    assert.ok(timeout > 30000, `${verb} timeout ${timeout} must exceed kill_timeout`);
  }
});

test('start explains when no release is installed', async (t) => {
  const f = fixture(t);
  if (windows) fs.rmdirSync(f.options.releaseLink);
  else fs.unlinkSync(f.options.releaseLink);
  await assert.rejects(startCommand('alpha', f.options), /no OpenViking SuperAgent release is installed/);
});

test('start reports readiness from the ready endpoint instead of polling PM2', async (t) => {
  const f = fixture(t);
  let jlistCalls = 0;
  const base = f.options.execFileImpl;
  f.options.execFileImpl = async (bin, args, options) => {
    if (args[0] === 'jlist') jlistCalls += 1;
    return base(bin, args, options);
  };
  const code = await startCommand('alpha', { ...f.options, readyOptions: { attempts: 2, intervalMs: 1 } });
  assert.equal(code, 0);
  assert.equal(f.apps.get('superagent-alpha'), 'online');
  assert.equal(f.commands.filter((command) => command.startsWith('start')).length, 1, 'started once');
  assert.equal(jlistCalls, 1, 'only the initial list; readiness comes from the endpoint');
  assert.match(f.output(), /superagent-alpha 已就绪/);
});

test('restart does not retry a terminal PM2 state', async (t) => {
  const f = fixture(t);
  const base = f.options.execFileImpl;
  let jlistCalls = 0;
  f.options.execFileImpl = async (bin, args, options) => {
    if (args[0] === 'jlist' && f.apps.has('superagent-alpha')) {
      jlistCalls += 1;
      return { stdout: JSON.stringify([{
        name: 'superagent-alpha',
        pm2_env: { status: 'errored', exit_code: 1, unstable_restarts: 2, pm_exec_path: path.join(fs.realpathSync(f.options.releaseLink), 'packages', 'daemon', 'src', 'main.mjs') },
      }]) };
    }
    return base(bin, args, options);
  };
  await assert.rejects(
    restartCommand('alpha', { ...f.options, readyOptions: { attempts: 40, intervalMs: 1, onlineTimeoutMs: 100 } }),
    /status=errored, exit_code=1, unstable_restarts=2/,
  );
  assert.equal(jlistCalls, 1);
});

test('restart gives each PM2 probe no more than the remaining online deadline', async (t) => {
  const f = fixture(t);
  const base = f.options.execFileImpl;
  const timeouts = [];
  f.options.execFileImpl = async (bin, args, options) => {
    if (args[0] === 'jlist' && f.apps.has('superagent-alpha')) {
      timeouts.push(options.timeout);
      return { stdout: JSON.stringify([{
        name: 'superagent-alpha',
        pm2_env: { status: 'one-launch-status', pm_exec_path: path.join(fs.realpathSync(f.options.releaseLink), 'packages', 'daemon', 'src', 'main.mjs') },
      }]) };
    }
    return base(bin, args, options);
  };
  await assert.rejects(
    restartCommand('alpha', { ...f.options, readyOptions: { attempts: 40, intervalMs: 1, onlineTimeoutMs: 5 } }),
    /status=one-launch-status/,
  );
  assert.ok(timeouts.length >= 1);
  assert.ok(timeouts.every((timeout) => timeout > 0 && timeout <= 5));
});

test('a failed instance does not keep the others out of PM2 or out of the dump', async (t) => {
  const f = fixture(t);
  // The instance's daemon never answers /ready, like a DSH start that timed out.
  const fetchImpl = async (url) => (url.includes(':3738/') ? { ok: false, status: 503 } : { ok: true });
  const code = await startCommand(undefined, {
    ...f.options, fetchImpl, readyOptions: { attempts: 2, intervalMs: 1, onlineTimeoutMs: 100 },
  });
  assert.equal(code, 1);
  // Both the failed instance and the other one are registered, and the other runs.
  assert.equal(f.apps.get('superagent-alpha'), 'online');
  assert.equal(f.apps.get('superagent-beta'), 'online');
  // The dump is written after the last start, so a resurrect brings it back.
  const lastStart = f.commands.findIndex((command) => command.includes('--only superagent-beta'));
  const save = f.commands.indexOf('save');
  assert.ok(lastStart >= 0, 'the other instance is started');
  assert.ok(save > lastStart, 'its start precedes the save');
  // The failure is reported by name with its reason; nothing is stopped or deleted.
  assert.match(f.stderr(), /superagent-alpha: daemon did not become ready.*503/);
  assert.ok(!f.commands.some((command) => command.startsWith('delete') || command.startsWith('stop')));
  assert.match(f.output(), /superagent-beta 已就绪/);
});

test('status lists every app with its pm2 state and readiness', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  await statusCommand(f.options);
  assert.match(f.output(), /superagent-alpha\s+运行中\s+就绪/);
  assert.match(f.output(), /superagent-beta\s+未启动\s+-/);
  if (!capabilities.console) assert.doesNotMatch(f.output(), /superagent-console/);
  else assert.match(f.output(), /superagent-console\s+未启动/);
});

test('status shows what each Feishu/Lark owner allowed, and start says when consent is missing', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const home = f.options.env.HOME;
  const agent = (id, port, extra) => ({ id, displayName: id, channel: 'lark', connectors: ['lark'], profile: `superagent-${id}`, port, model: 'codex',
    dataDir: path.join(home, 'data', id), workspace: path.join(home, 'workspace', id), ovConfig: path.join(home, `${id}.json`), ...extra });
  fs.writeFileSync(path.join(home, '.ov-superagent', 'config.json'), JSON.stringify({
    version: 1, defaultInstance: 'alpha', env: {},
    agents: [
      agent('alpha', 3738, { privacyConsent: { version: 1, acceptedAt: '2026-12-01T00:00:00.000Z', capabilities: ['ownerDocs', 'linkAutoGrant'] } }),
      agent('beta', 3739),
    ],
  }));
  await statusCommand(f.options);
  assert.match(f.output(), /superagent-alpha[^\n]+\n\s+隐私授权：以你的身份读文档、发文档链接时给群开权限\n/);
  assert.match(f.output(), /superagent-beta[^\n]+\n\s+隐私授权：未确认\n/);

  const started = fixture(t, []);
  fs.mkdirSync(path.join(started.options.env.HOME, '.ov-superagent'), { recursive: true });
  fs.writeFileSync(path.join(started.options.env.HOME, '.ov-superagent', 'config.json'), fs.readFileSync(path.join(home, '.ov-superagent', 'config.json')));
  await startCommand('beta', started.options);
  assert.match(started.output(), /beta 的隐私授权还没确认：运行 setup，修改 beta 时会先确认/);
  assert.doesNotMatch(started.output(), /alpha 的隐私授权/, 'only the instances being started');
});

test('status names the manifest settings this version ignores', async (t) => {
  const f = fixture(t);
  const home = f.options.env.HOME;
  fs.writeFileSync(path.join(home, '.ov-superagent', 'config.json'), JSON.stringify({
    version: 1,
    defaultInstance: 'alpha',
    env: { OV_SUPERAGENT_COGNITION_MAX_CHARS: '120000' },
    agents: [{
      id: 'alpha', displayName: 'Alpha', profile: 'superagent-alpha', port: 3738, model: 'codex',
      dataDir: path.join(home, 'data'), workspace: path.join(home, 'workspace'), ovConfig: path.join(home, 'ov.json'),
    }],
  }));
  await statusCommand(f.options);
  assert.match(f.output(), /superagent-alpha\s+未启动/);
  assert.match(f.output(), /已忽略.*config\.json 删掉：env\.OV_SUPERAGENT_COGNITION_MAX_CHARS/);
});

test('status names the model to write for a retired per-runtime model variable', async (t) => {
  const f = fixture(t);
  const home = f.options.env.HOME;
  fs.writeFileSync(path.join(home, '.ov-superagent', 'config.json'), JSON.stringify({
    version: 1,
    defaultInstance: 'alpha',
    env: { OV_SUPERAGENT_AGY_MODEL: 'gemini-3.8-flash-high' },
    agents: [{
      id: 'alpha', displayName: 'Alpha', profile: 'superagent-alpha', port: 3738, model: 'agy',
      dataDir: path.join(home, 'data'), workspace: path.join(home, 'workspace'), ovConfig: path.join(home, 'ov.json'),
    }],
  }));
  await statusCommand(f.options);
  assert.match(f.output(), /OV_SUPERAGENT_AGY_MODEL 已不再支持，agents\[0\]\.model 暂按 "agy:gemini-3\.8-flash-high" 运行：把 \S+config\.json 里的 model 改成 "agy:gemini-3\.8-flash-high"，再删掉 OV_SUPERAGENT_AGY_MODEL/);
  assert.doesNotMatch(f.output(), /已忽略/);
});


// A home whose manifest names `alpha`, and a pm2 that lists `entries` (with
// the facts `jlist` gives: pid, uptime, restarts, exit code, log).
function pm2Home(t, entries) {
  const f = fixture(t);
  const home = f.options.env.HOME;
  const dataDir = path.join(home, 'data', 'alpha');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(home, '.ov-superagent', 'config.json'), JSON.stringify({
    version: 1, defaultInstance: 'alpha', env: {}, agents: [{
      id: 'alpha', displayName: 'alpha', profile: 'superagent-alpha', port: 3738, model: 'codex',
      dataDir, workspace: path.join(home, 'workspace', 'alpha'), ovConfig: path.join(home, 'alpha.json'),
    }],
  }));
  const script = fs.realpathSync(path.join(f.options.releaseLink, 'packages', 'daemon', 'src', 'main.mjs'));
  const listed = entries.map(([status, { restarts = 0, exitCode = 0 } = {}]) => ({
    name: 'superagent-alpha',
    pid: 3410,
    pm2_env: {
      status, pm_exec_path: script, pm_uptime: Date.now() - 90_000, restart_time: restarts, exit_code: exitCode,
      pm_err_log_path: '/tmp/logs/superagent-alpha-error.log',
    },
  }));
  f.options.execFileImpl = async (bin, args) => ({ stdout: args[0] === 'jlist' ? JSON.stringify(listed) : '' });
  return { f, dataDir, lockPath: path.join(dataDir, 'daemon.lock') };
}

const failedStart = (dataDir, message) => fs.writeFileSync(path.join(dataDir, 'daemon.last-start.json'),
  JSON.stringify({ at: '2026-12-12T17:03:02.000Z', message }));

test('status says why an instance that keeps failing is not serving', async (t) => {
  // "waiting restart" is what pm2 shows between two failed starts, which
  // with the backoff is most of the time; "errored" once it gives up.
  for (const [status, label] of [['waiting restart', '等待重启'], ['errored', '出错了']]) {
    const { f, dataDir, lockPath } = pm2Home(t, [[status, { restarts: 9, exitCode: 1 }]]);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999, hostname: os.hostname(), startedAt: '2026-12-12T16:58:03.000Z' }));
    failedStart(dataDir, 'another ov-superagent instance is running (pid 1522)');
    await statusCommand(f.options);
    const output = f.output();
    // No pid: the process that had it has exited.
    assert.match(output, new RegExp(`superagent-alpha\\s+${label}\\s+-\\s+起于 \\S+（1 分钟）\\s+重启 9 次\\s+退出码 1`));
    assert.match(output, /锁 .*daemon\.lock：写锁的进程已经不在了/);
    assert.match(output, /最近一次启动失败 \d\d:\d\d:\d\d：another ov-superagent instance is running \(pid 1522\)/);
    assert.match(output, /日志 \/tmp\/logs\/superagent-alpha-error\.log/);
  }
});

test('status gives a ready instance its model and connectors', async (t) => {
  const { f } = pm2Home(t, [['online', { restarts: 1 }]]);
  await statusCommand({
    ...f.options,
    fetchImpl: async () => ({ ok: true, json: async () => ({ router: { model: 'deepseek-flash' }, connectors: { lark: { state: 'running' } } }) }),
  });
  assert.match(f.output(), /superagent-alpha\s+运行中\s+就绪\s+pid 3410.*重启 1 次/);
  assert.match(f.output(), /model deepseek-flash {2}lark running/);
  assert.doesNotMatch(f.output(), /锁|日志/);
});

test('lock says whose the lock is, and --break removes only one nothing holds', async (t) => {
  const { f, lockPath } = pm2Home(t, []);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999, hostname: os.hostname(), startedAt: '2026-12-12T16:58:03.000Z' }));
  await lockCommand('alpha', f.options);
  assert.match(f.output(), /写锁的进程已经不在了[\s\S]*可以删除：ovsa lock alpha --break/);
  assert.ok(fs.existsSync(lockPath));
  await lockCommand('alpha', { ...f.options, break: true });
  assert.ok(!fs.existsSync(lockPath));

  // This process, as the record writes it: running, so it stays.
  fs.writeFileSync(lockPath, JSON.stringify(processIdentity()));
  await lockCommand('alpha', { ...f.options, break: true });
  assert.match(f.output(), /实例在运行，锁不能删/);
  assert.ok(fs.existsSync(lockPath));
});

test('start quotes the last start failure, not only pm2\'s exit code', async (t) => {
  const { f, dataDir } = pm2Home(t, [['online', { restarts: 10, exitCode: 1 }]]);
  failedStart(dataDir, 'cannot tell whether daemon.lock is held (alive-without-identity)');
  assert.equal(await startCommand('alpha', { ...f.options, fetchImpl: async () => ({ ok: false, status: 503 }) }), 1);
  assert.match(f.stderr(), /superagent-alpha: daemon did not become ready/);
  assert.match(f.stderr(), /最近一次启动失败 \d\d:\d\d:\d\d：cannot tell whether daemon\.lock is held/);
});
