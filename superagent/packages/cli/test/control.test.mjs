// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appsFor, pm2StopTimeout, restartCommand, restartDirect, restartManaged, startCommand, statusCommand, stopCommand } from '../src/control.mjs';
import { createUpdaterServer, restartApps } from '../../updater/src/server.mjs';
import { listJobs } from '../../updater/src/jobs.mjs';

import { capabilities } from '../../daemon/src/capabilities.mjs';

const windows = process.platform === 'win32';
const TARGETS = JSON.stringify({
  alpha: { app: 'superagent-alpha', readyUrl: 'http://127.0.0.1:3738/ready', upgradeSharedWeb: false },
  beta: { app: 'superagent-beta', readyUrl: 'http://127.0.0.1:3739/ready', upgradeSharedWeb: false },
});

// The updater in these tests reads its targets from the process environment.
process.env.OV_SUPERAGENT_UPDATER_TARGETS_JSON = TARGETS;

// An updater on the fixture's socket that restarts through the fixture's fake pm2.
async function fixtureUpdater(t, f, overrides = {}) {
  const updater = await createUpdaterServer({
    socketPath: f.options.socketPath,
    jobsDir: path.join(path.dirname(f.options.socketPath), 'updater-jobs'),
    restart: (request, options) => restartApps(request, {
      ...options, releaseLink: f.options.releaseLink, pm2Bin: 'pm2', pm2Env: {},
      execFileImpl: f.options.execFileImpl, fetchImpl: f.options.fetchImpl, readyOptions: f.options.readyOptions,
    }),
    upgrade: async () => { throw new Error('not used'); },
    ...overrides,
  });
  t.after(async () => { await updater.idle(); await updater.close(); });
  return updater;
}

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
    env: { OV_SUPERAGENT_UPDATER_TARGETS_JSON: TARGETS, HOME: home, USERPROFILE: home }, releaseLink, execFileImpl, fetchImpl,
    pm2Bin: 'pm2', socketPath: path.join(home, '.ov-superagent', 'updater.sock'), readyOptions: { attempts: 1, intervalMs: 1 },
    stdout: { write: (text) => { output += text; } },
    stderr: { write: (text) => { errors += text; } },
  };
  return { options, commands, timeouts, ready, apps, output: () => output, stderr: () => errors };
}

test('a target names one instance, the Web, the updater, or everything', () => {
  const targets = JSON.parse(TARGETS);
  assert.deepEqual(appsFor('beta', targets).map(({ app }) => app), ['superagent-beta']);
  assert.deepEqual(appsFor(undefined, targets).map(({ app }) => app), ['superagent-alpha', 'superagent-beta', 'superagent-web', ...(capabilities.updater ? ['superagent-updater'] : [])]);
  assert.deepEqual(appsFor('web', targets).map(({ app }) => app), ['superagent-web']);
  assert.throws(() => appsFor('gamma', targets), /unknown instance gamma/);
});

test('start registers every app, then reports readiness; online apps are left alone', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const result = await startCommand(undefined, { ...f.options, socketPath: '/nonexistent.sock' }).catch((error) => error.message);
  // The updater never answers on a nonexistent socket; every other app did.
  assert.equal(result, capabilities.updater ? 1 : 0);
  assert.deepEqual(f.commands.filter((command) => command.startsWith('start')), [
    `start ${fs.realpathSync(path.join(path.dirname(f.options.releaseLink), 'releases', '0.4.0-test', 'ecosystem.config.cjs'))} --only superagent-beta --update-env`,
    `start ${fs.realpathSync(path.join(path.dirname(f.options.releaseLink), 'releases', '0.4.0-test', 'ecosystem.config.cjs'))} --only superagent-web --update-env`,
    ...(capabilities.updater ? [`start ${fs.realpathSync(path.join(path.dirname(f.options.releaseLink), 'releases', '0.4.0-test', 'ecosystem.config.cjs'))} --only superagent-updater --update-env`] : []),
  ]);
  assert.match(f.output(), /superagent-alpha 已就绪/);
  assert.deepEqual(f.ready, ['http://127.0.0.1:3738/ready', 'http://127.0.0.1:3739/ready', 'http://127.0.0.1:3737/ready']);
  if (!capabilities.updater) assert.equal(f.stderr(), '');
  else assert.match(f.stderr(), /superagent-updater: updater did not become ready/);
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

test('start checks an already online updater socket instead of announcing success', async (t) => {
  const f = fixture(t, ['superagent-updater']);
  if (!capabilities.updater) {
    await assert.rejects(startCommand('updater', f.options), /release updater is not available on this platform/);
  } else {
    // Readiness is a report now: the socket never answers, so start returns 1.
    const code = await startCommand('updater', f.options);
    assert.equal(code, 1);
    assert.match(f.stderr(), /superagent-updater: updater did not become ready/);
  }
  assert.doesNotMatch(f.output(), /已经在运行/);
});

test('restart hands the apps to the updater and returns once the job is accepted', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const updater = await fixtureUpdater(t, f);
  assert.equal(await restartCommand('alpha', f.options), 0);
  const [, jobId] = /Restart job (\S+) accepted|重启任务 (\S+) 已提交/.exec(f.output()).filter(Boolean);
  await updater.idle();
  const [job] = listJobs(updater.jobsDir);
  assert.equal(job.id, jobId);
  assert.equal(job.kind, 'restart');
  assert.equal(job.status, 'succeeded');
  assert.deepEqual(job.apps, [{ app: 'superagent-alpha', status: 'restarted', error: null }]);
  // The updater did the pm2 work: delete, start, save.
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ')[0]),
    ['delete', 'start', 'save']);
  assert.equal(fs.existsSync(path.join(path.dirname(f.options.releaseLink), 'deploy.lock')), false);
});

test('restart --wait follows the job and reports each app', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  await fixtureUpdater(t, f);
  assert.equal(await restartCommand('alpha', { ...f.options, wait: true, pollIntervalMs: 5 }), 0);
  assert.match(f.output(), /superagent-alpha: (已重启并就绪|restarted and ready)/);

  // A failing app fails the job, and --wait says which one and why.
  const base = f.options.execFileImpl;
  f.options.execFileImpl = async (bin, args, options) => {
    if (args[0] === 'start') throw new Error('pm2 start exploded');
    return base(bin, args, options);
  };
  assert.equal(await restartCommand('alpha', { ...f.options, wait: true, pollIntervalMs: 5 }), 1);
  assert.match(f.stderr(), /superagent-alpha: .*pm2 start exploded/);
});

test('restart without a reachable updater is an error, never an in-process restart', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  await assert.rejects(restartCommand('alpha', f.options), /updater is not reachable|连不上升级服务/);
  await assert.rejects(restartCommand('alpha', { ...f.options, wait: true }), /updater is not reachable|连不上升级服务/);
  assert.deepEqual(f.commands, [], 'pm2 was never asked for anything');
  assert.equal(f.apps.get('superagent-alpha'), 'online');
});

test('the same requestId never restarts twice', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  const updater = await fixtureUpdater(t, f);
  await restartCommand('alpha', { ...f.options, requestId: 'same-request', wait: true, pollIntervalMs: 5 });
  await restartCommand('alpha', { ...f.options, requestId: 'same-request', wait: true, pollIntervalMs: 5 });
  assert.equal(listJobs(updater.jobsDir).length, 1);
  assert.equal(f.commands.filter((command) => command.startsWith('start')).length, 1);
});

test('restart updater is done by the CLI itself, under the deploy lock', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-updater']);
  const updater = await fixtureUpdater(t, f);
  const lock = path.join(path.dirname(f.options.releaseLink), 'deploy.lock');
  const base = f.options.execFileImpl;
  let lockedDuringDelete = false;
  f.options.execFileImpl = async (bin, args, options) => {
    if (args[0] === 'delete') lockedDuringDelete = fs.existsSync(lock);
    return base(bin, args, options);
  };
  assert.equal(await restartCommand('updater', f.options), 0);
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ').slice(0, 2).join(' ')),
    ['delete superagent-updater', `start ${path.join(fs.realpathSync(f.options.releaseLink), 'ecosystem.config.cjs')}`, 'save']);
  assert.equal(lockedDuringDelete, true);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(listJobs(updater.jobsDir).length, 0, 'no job: the updater cannot restart itself');

  // While a deploy, an upgrade or a job holds the lock, the updater stays up.
  f.commands.length = 0;
  fs.mkdirSync(lock);
  await assert.rejects(restartCommand('updater', f.options), /another ov-superagent deploy or upgrade is running/);
  assert.deepEqual(f.commands, []);
  fs.rmdirSync(lock);
});

test('setup and login restart through the updater when it is up, in process when it is not', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-web']);
  // No updater yet (first setup restarts the Web before starting it).
  assert.equal(await restartManaged('web', f.options), 0);
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ')[0]),
    ['delete', 'start', 'save']);
  f.commands.length = 0;
  const updater = await fixtureUpdater(t, f);
  assert.equal(await restartManaged('web', { ...f.options, pollIntervalMs: 5 }), 0);
  const [job] = listJobs(updater.jobsDir);
  assert.equal(job.status, 'succeeded', 'the caller got the app back, not just a job id');
  assert.deepEqual(job.apps.map(({ app }) => app), ['superagent-web']);
});

// An updater left running from a release before the job API: /ready answers
// without `jobs`, everything else is 404. The fake pm2's start of
// superagent-updater replaces it with one that accepts jobs.
async function oldUpdater(t, f) {
  const state = { old: true, posts: [] };
  const server = http.createServer((request, response) => {
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.url === '/ready') return send(200, state.old ? { status: 'ready', activeTarget: null } : { status: 'ready', jobs: true });
    request.resume();
    request.on('end', () => {
      state.posts.push([request.url, state.old]);
      if (state.old) send(404, { error: 'not found' });
      else send(202, { jobId: 'job-after-swap', kind: 'restart', status: 'queued' });
    });
  });
  await new Promise((resolve) => server.listen(f.options.socketPath, resolve));
  t.after(() => server.close());
  const base = f.options.execFileImpl;
  f.options.execFileImpl = async (bin, args, options) => {
    if (args[0] === 'start' && args[3] === 'superagent-updater' && !state.stuck) state.old = false;
    return base(bin, args, options);
  };
  return state;
}

test('an updater from before the job API is replaced from the installed release, then asked again', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-alpha', 'superagent-updater']);
  const state = await oldUpdater(t, f);
  assert.equal(await restartCommand('alpha', f.options), 0);
  assert.deepEqual(state.posts, [['/v1/restart', true], ['/v1/restart', false]]);
  // Only the updater was restarted here; alpha is the new updater's job.
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ').slice(0, 2).join(' ')),
    ['delete superagent-updater', `start ${path.join(fs.realpathSync(f.options.releaseLink), 'ecosystem.config.cjs')}`, 'save']);
  assert.match(f.output(), /job-after-swap/);

  // Still too old after that: one retry, then an error that names the step.
  state.old = true;
  state.stuck = true;
  state.posts.length = 0;
  await assert.rejects(restartCommand('alpha', f.options), /ovsa restart updater/);
  assert.equal(state.posts.length, 2);
});

test('setup and login restart in process when the running updater has no job API', { skip: windows || !capabilities.updater }, async (t) => {
  const f = fixture(t, ['superagent-web', 'superagent-updater']);
  const state = await oldUpdater(t, f);
  assert.equal(await restartManaged('web', f.options), 0);
  assert.deepEqual(state.posts, [], 'the old updater was not asked');
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ').slice(0, 2).join(' ')),
    ['delete superagent-web', `start ${path.join(fs.realpathSync(f.options.releaseLink), 'ecosystem.config.cjs')}`, 'save']);
});

test('an in-process restart replaces a running app; stop leaves a stopped app; both save the pm2 list', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  await restartDirect('alpha', f.options);
  assert.deepEqual(f.commands.filter((command) => !command.startsWith('jlist')).map((command) => command.split(' ')[0]),
    ['delete', 'start', 'save']);
  await stopCommand('alpha', f.options);
  assert.equal(f.apps.get('superagent-alpha'), 'stopped');
  assert.equal(f.commands.at(-1), 'save');
});

test('delete and stop wait longer than the app kill_timeout', async (t) => {
  assert.equal(pm2StopTimeout({ pm2_env: { kill_timeout: 30000 } }), 60_000);
  assert.equal(pm2StopTimeout({ pm2_env: { kill_timeout: 5000 } }), 35_000);
  assert.equal(pm2StopTimeout(undefined), 60_000);
  const f = fixture(t, ['superagent-alpha']);
  await restartDirect('alpha', f.options);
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
    restartDirect('alpha', { ...f.options, readyOptions: { attempts: 40, intervalMs: 1, onlineTimeoutMs: 100 } }),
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
    restartDirect('alpha', { ...f.options, readyOptions: { attempts: 40, intervalMs: 1, onlineTimeoutMs: 5 } }),
    /status=one-launch-status/,
  );
  assert.ok(timeouts.length >= 1);
  assert.ok(timeouts.every((timeout) => timeout > 0 && timeout <= 5));
});

test('a failed instance does not keep the shared Web out of PM2 or out of the dump', async (t) => {
  const f = fixture(t);
  // The instance's daemon never answers /ready, like a DSH start that timed out.
  const fetchImpl = async (url) => (url.includes(':3738/') ? { ok: false, status: 503 } : { ok: true });
  const code = await startCommand(undefined, {
    ...f.options, fetchImpl, readyOptions: { attempts: 2, intervalMs: 1, onlineTimeoutMs: 100 },
  });
  assert.equal(code, 1);
  // Both the failed instance and the Web are registered, and the Web runs.
  assert.equal(f.apps.get('superagent-alpha'), 'online');
  assert.equal(f.apps.get('superagent-web'), 'online');
  // The dump is written after the Web start, so a resurrect brings it back.
  const webStart = f.commands.findIndex((command) => command.includes('--only superagent-web'));
  const save = f.commands.indexOf('save');
  assert.ok(webStart >= 0, 'the Web is started');
  assert.ok(save > webStart, 'the Web start precedes the save');
  // The failure is reported by name with its reason; the Web is not stopped or deleted.
  assert.match(f.stderr(), /superagent-alpha: daemon did not become ready.*503/);
  assert.ok(!f.commands.some((command) => command.startsWith('delete') || command.startsWith('stop')));
  assert.match(f.output(), /superagent-beta 已就绪/);
  assert.match(f.output(), /superagent-web 已就绪/);
});

test('status lists every app with its pm2 state and readiness', async (t) => {
  const f = fixture(t, ['superagent-alpha']);
  await statusCommand(f.options);
  assert.match(f.output(), /superagent-alpha\s+运行中\s+就绪/);
  assert.match(f.output(), /superagent-beta\s+未启动\s+-/);
  if (!capabilities.updater) assert.doesNotMatch(f.output(), /superagent-updater/);
  else assert.match(f.output(), /superagent-updater\s+未启动/);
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

