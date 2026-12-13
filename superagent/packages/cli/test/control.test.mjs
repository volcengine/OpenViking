// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appsFor, lockCommand, pm2StopTimeout, restartCommand, startCommand, statusCommand, stopCommand } from '../src/control.mjs';

import { capabilities } from '../../daemon/src/capabilities.mjs';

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
  const commands = [];
  const timeouts = [];
  const execFileImpl = async (bin, args, execOptions = {}) => {
    commands.push(args.join(' '));
    timeouts.push([args[0], execOptions.timeout]);
    const [verb] = args;
    if (verb === 'jlist') {
      return { stdout: JSON.stringify([...apps].map(([name, status]) => ({ name, pm2_env: { status, pm_exec_path: script, kill_timeout: 30000 } }))) };
    }
    if (verb === 'start') apps.set(args[3], 'online');
    if (verb === 'stop') apps.set(args[1], 'stopped');
    if (verb === 'delete') apps.delete(args[1]);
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
  return { options, commands, timeouts, ready, apps, output: () => output, stderr: () => errors };
}

test('a target names one instance, the console, or everything', () => {
  const targets = JSON.parse(TARGETS);
  assert.deepEqual(appsFor('beta', targets).map(({ app }) => app), ['superagent-beta']);
  assert.deepEqual(appsFor(undefined, targets).map(({ app }) => app), ['superagent-alpha', 'superagent-beta', ...(capabilities.upgrade ? ['superagent-console'] : [])]);
  assert.throws(() => appsFor('web', targets), /unknown instance web/);
  assert.throws(() => appsFor('gamma', targets), /unknown instance gamma/);
});

test('start registers every app, then reports readiness; online apps are left alone', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const result = await startCommand(undefined, { ...f.options, socketPath: '/nonexistent.sock' }).catch((error) => error.message);
  // The console never answers on a nonexistent socket; every other app did.
  assert.equal(result, capabilities.upgrade ? 1 : 0);
  assert.deepEqual(f.commands.filter((command) => command.startsWith('start')), [
    `start ${fs.realpathSync(path.join(path.dirname(f.options.releaseLink), 'releases', '0.4.0-test', 'ecosystem.config.cjs'))} --only superagent-beta --update-env`,
    ...(capabilities.upgrade ? [`start ${fs.realpathSync(path.join(path.dirname(f.options.releaseLink), 'releases', '0.4.0-test', 'ecosystem.config.cjs'))} --only superagent-console --update-env`] : []),
  ]);
  assert.match(f.output(), /superagent-alpha 已就绪/);
  assert.deepEqual(f.ready, ['http://127.0.0.1:3738/ready', 'http://127.0.0.1:3739/ready']);
  if (!capabilities.upgrade) assert.equal(f.stderr(), '');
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
  if (!capabilities.upgrade) {
    await assert.rejects(startCommand('console', f.options), /console is not available on this platform/);
  } else {
    // Readiness is a report now: the socket never answers, so start returns 1.
    const code = await startCommand('console', f.options);
    assert.equal(code, 1);
    assert.match(f.stderr(), /superagent-console: console did not become ready/);
  }
  assert.doesNotMatch(f.output(), /已经在运行/);
});

test('restart replaces a running app; stop leaves a stopped app; both save the pm2 list', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  await restartCommand('alpha', f.options);
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ')[0]),
    ['delete', 'start', 'save']);
  await stopCommand('alpha', f.options);
  assert.equal(f.apps.get('superagent-alpha'), 'stopped');
  assert.equal(f.commands.at(-1), 'save');
});

test('starting the console retires the superagent-updater of a release from before the rename', { skip: !capabilities.upgrade }, async (t) => {
  // install.sh moved `current` to this release; the old console still runs
  // under its old name and holds the socket.
  const restart = fixture(t, ['superagent-updater']);
  await assert.rejects(restartCommand('console', restart.options), /console did not become ready/);
  const verbs = (f) => f.commands.filter((command) => !command.startsWith('jlist'));
  assert.equal(verbs(restart)[0], 'delete superagent-updater');
  assert.match(verbs(restart)[1], /^start .* --only superagent-console --update-env$/);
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

test('delete and stop wait longer than the app kill_timeout', async (t) => {
  assert.equal(pm2StopTimeout({ pm2_env: { kill_timeout: 30000 } }), 60_000);
  assert.equal(pm2StopTimeout({ pm2_env: { kill_timeout: 5000 } }), 35_000);
  assert.equal(pm2StopTimeout(undefined), 60_000);
  const f = fixture(t, ['superagent-alpha']);
  await restartCommand('alpha', f.options);
  await stopCommand('alpha', f.options);
  for (const verb of ['delete', 'stop']) {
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
  if (!capabilities.upgrade) assert.doesNotMatch(f.output(), /superagent-console/);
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


// One pm2 entry as `jlist` prints it, with the facts `status` now shows.
function pm2Entry(app, {
  status = 'online', pid = 3410, uptime = Date.now() - 90_000, restarts = 0, exitCode = 0,
} = {}) {
  return {
    name: app,
    pid,
    pm2_env: {
      status,
      pm_exec_path: path.join(process.cwd(), 'packages', 'daemon', 'src', 'main.mjs'),
      pm_uptime: uptime,
      restart_time: restarts,
      exit_code: exitCode,
      pm_err_log_path: `/tmp/logs/${app}-error.log`,
    },
  };
}

// A home with a manifest naming `alpha`, so the instance directory is known.
function manifestHome(f, agents = ['alpha']) {
  const home = f.options.env.HOME;
  const agent = (id, port) => ({
    id, displayName: id, profile: `superagent-${id}`, port, model: 'codex',
    dataDir: path.join(home, 'data', id), workspace: path.join(home, 'workspace', id), ovConfig: path.join(home, `${id}.json`),
  });
  fs.writeFileSync(path.join(home, '.ov-superagent', 'config.json'), JSON.stringify({
    version: 1, defaultInstance: agents[0], env: {}, agents: agents.map((id, index) => agent(id, 3738 + index)),
  }));
}

function withPm2(f, entries) {
  // Inside the installed release, so `start` accepts the entry it is told about.
  const script = fs.realpathSync(path.join(f.options.releaseLink, 'packages', 'daemon', 'src', 'main.mjs'));
  const listed = entries.map((entry) => ({ ...entry, pm2_env: { ...entry.pm2_env, pm_exec_path: script } }));
  f.options.execFileImpl = async (bin, args) => {
    if (args[0] === 'jlist') return { stdout: JSON.stringify(listed) };
    return { stdout: '' };
  };
  return f;
}

test('status shows the process, when it started, how often it restarted and why it is not serving', async (t) => {
  const f = withPm2(fixture(t), [pm2Entry('superagent-alpha', { status: 'errored', restarts: 10, exitCode: 1 })]);
  manifestHome(f);
  const dataDir = path.join(f.options.env.HOME, 'data', 'alpha');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'daemon.lock'), JSON.stringify({ pid: 1522, hostname: os.hostname(), startedAt: '2026-12-12T16:58:03.000Z' }));
  fs.writeFileSync(path.join(dataDir, 'daemon.last-start.json'), JSON.stringify({
    at: '2026-12-12T17:03:02.000Z', message: 'another ov-superagent instance is running (pid 1522)',
  }));

  await statusCommand(f.options);
  const output = f.output();
  assert.match(output, /superagent-alpha\s+出错了\s+\S+\s+pid 3410.*重启 10 次.*退出码 1/);
  // A pid that no longer exists: the lock is reported as reclaimable, not as a
  // running instance, and the failure that kept the instance down is quoted.
  assert.match(output, /锁 .*daemon\.lock：写锁的进程已经不在了/);
  assert.match(output, /最近一次启动失败 \S+ another ov-superagent instance is running \(pid 1522\)/);
  assert.match(output, /日志 \/tmp\/logs\/superagent-alpha-error\.log/);
});

test('status explains an instance that pm2 is about to restart again', async (t) => {
  // Between two failed starts pm2 reports "waiting restart", which with the
  // backoff is most of the time an instance is down.
  const f = withPm2(fixture(t), [pm2Entry('superagent-alpha', { status: 'waiting restart', restarts: 9, exitCode: 1 })]);
  manifestHome(f);
  const dataDir = path.join(f.options.env.HOME, 'data', 'alpha');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'daemon.last-start.json'), JSON.stringify({
    at: '2026-12-12T17:03:02.000Z', message: 'another ov-superagent instance is running (pid 1522)',
  }));

  await statusCommand(f.options);
  const output = f.output();
  assert.match(output, /superagent-alpha\s+等待重启\s+\S+\s+pid 3410.*重启 9 次.*退出码 1/);
  assert.match(output, /锁 .*daemon\.lock：没有锁文件/);
  assert.match(output, /最近一次启动失败 \S+ another ov-superagent instance is running \(pid 1522\)/);
});

test('status reports what a ready instance says about itself', async (t) => {
  const f = withPm2(fixture(t), [pm2Entry('superagent-alpha', { restarts: 1 })]);
  manifestHome(f);
  await statusCommand({
    ...f.options,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ uptimeSeconds: 7200, router: { model: 'claude-sonnet-4.5' }, connectors: { lark: 'running' } }),
    }),
  });
  assert.match(f.output(), /superagent-alpha\s+运行中\s+就绪\s+pid 3410/);
  assert.match(f.output(), /重启 1 次/);
  assert.match(f.output(), /model claude-sonnet-4\.5/);
  assert.match(f.output(), /实例报告运行 2 小时 0 分/);
});

test('status --json carries the same facts for scripts', async (t) => {
  const f = withPm2(fixture(t), [pm2Entry('superagent-alpha', { restarts: 2 })]);
  manifestHome(f);
  const dataDir = path.join(f.options.env.HOME, 'data', 'alpha');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'daemon.last-start.json'), JSON.stringify({ at: '2026-12-12T17:03:02.000Z', message: 'boom' }));
  await statusCommand({
    ...f.options,
    json: true,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  const parsed = JSON.parse(f.output());
  const alpha = parsed.apps.find(({ app }) => app === 'alpha' || app === 'superagent-alpha');
  assert.equal(alpha.pid, 3410);
  assert.equal(alpha.restarts, 2);
  assert.equal(alpha.ready, false);
  assert.equal(alpha.lastStart.message, 'boom');
  assert.equal(alpha.lock.state, 'free');
});

test('lock --check names the verdict, --break reclaims only what the evidence calls stale', async (t) => {
  const f = withPm2(fixture(t), []);
  manifestHome(f);
  const dataDir = path.join(f.options.env.HOME, 'data', 'alpha');
  const lockPath = path.join(dataDir, 'daemon.lock');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999, hostname: os.hostname(), startedAt: '2026-12-12T16:58:03.000Z' }));

  await lockCommand('alpha', f.options);
  assert.match(f.output(), /过期：写锁的进程已经不在了/);
  assert.match(f.output(), /ovsa lock --break/);
  assert.ok(fs.existsSync(lockPath), '--check only reads');

  await lockCommand('alpha', { ...f.options, break: true });
  assert.match(f.output(), /已回收/);
  assert.ok(!fs.existsSync(lockPath));
  assert.ok(fs.existsSync(`${lockPath}.reclaimed`), 'the reason stays readable afterwards');
});

test('start quotes the last start failure instead of only pm2\'s exit code', async (t) => {
  const f = withPm2(fixture(t), [pm2Entry('superagent-alpha', { restarts: 10, exitCode: 1 })]);
  manifestHome(f);
  const dataDir = path.join(f.options.env.HOME, 'data', 'alpha');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'daemon.last-start.json'), JSON.stringify({
    at: '2026-12-12T17:03:02.000Z', message: 'cannot decide whether the daemon lock is stale (lock-unreadable)',
  }));
  const code = await startCommand('alpha', { ...f.options, fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(code, 1);
  assert.match(f.stderr(), /superagent-alpha: daemon did not become ready/);
  assert.match(f.stderr(), /最近一次启动失败 \S+ cannot decide whether the daemon lock is stale/);
});
