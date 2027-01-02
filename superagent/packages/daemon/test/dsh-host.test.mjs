// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's side of the shared host: one process, how a session gets its
// connection, and what ends it. The host itself is a stand-in that answers the
// private pipe and listens where it is told to.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { DshHost } from '../src/dsh-host/manager.mjs';
import { dshProfilePatchPath } from '../src/dsh-runtime.mjs';

const later = ms => new Promise(resolve => setTimeout(resolve, ms));

// `leaves`: how the host takes `shutdown`; by default it exits at once.
function fixture(t, { answer = () => ({}), leaves = child => child.emit('exit', 0, null), config: extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-host-'));
  const config = { dataDir: dir, workspace: dir, connectors: [], dshSkillRoots: [], actionSocketPath: path.join(dir, 'actions.sock'), ...extra };
  const children = [], sockets = [], servers = [], logged = [];
  const logger = { debug() {}, warn: (event, data) => logged.push([event, data]) };
  const host = new DshHost(config, { logger, spawnHost(command, args, options) {
    const child = Object.assign(new EventEmitter(), { command, args, options, requests: [], signals: [],
      // No process has this id, so a signal to its group falls back to kill().
      pid: 2 ** 30, exitCode: null, kill(signal) { this.signals.push(signal); },
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.on('data', async chunk => {
      for (const line of chunk.toString().trim().split('\n')) {
        const request = JSON.parse(line);
        child.requests.push(request);
        if (request.method === 'host/listen') {
          fs.rmSync(request.params.socketPath, { force: true });
          const server = net.createServer(socket => { sockets.push(socket); socket.on('error', () => {}); socket.resume(); });
          servers.push(server);
          await new Promise(resolve => server.listen(request.params.socketPath, resolve));
        }
        const reply = await answer(request);
        if (request.method === 'shutdown') { leaves(child); continue; }
        if (reply) child.stdout.write(`${JSON.stringify({ id: request.id, ...(reply.error ? reply : { result: reply }) })}\n`);
      }
    });
    children.push(child);
    return child;
  } });
  t.after(async () => {
    await host.close();
    for (const socket of sockets) socket.destroy();
    for (const server of servers) server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const spec = role => ({ role, preset: role, owner: role, policy: `policy of ${role}`, authority: `${role}-secret`, cwd: dir, enforceRouterBudget: false });
  return { dir, config, host, children, sockets, logged, spec };
}

test('sessions share one host, and what they may do reaches it over the pipe alone', async t => {
  const { dir, host, children, spec } = fixture(t);
  const [worker, router] = await Promise.all([host.connect(spec('worker')), host.connect(spec('router'))]);
  assert.equal(children.length, 1);
  const [child] = children;
  assert.deepEqual(child.args.slice(0, 3), ['--profile', 'sdk-preset', '--patch']);
  assert.ok(fs.existsSync(child.args[3]));
  assert.equal(child.options.env.PERSONAL_AGENT_AUTHORITY, undefined);
  assert.equal(child.options.env.PERSONAL_AGENT_SOCKET, undefined);
  const outside = JSON.stringify([child.args, child.options.env]) + fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('\n');
  for (const secret of ['worker-secret', 'router-secret', worker.token, router.token]) assert.ok(!outside.includes(secret), secret);

  assert.notEqual(worker.token, router.token);
  const [listen, ...registered] = child.requests;
  assert.equal(listen.method, 'host/listen');
  assert.deepEqual(listen.params.shellLimits, { routerMs: 30_000, workerDefaultMs: 300_000, workerMaxMs: 3_600_000 });
  const { params } = registered.find(request => request.params.token === worker.token);
  assert.equal(params.spec.authority, 'worker-secret');
  assert.deepEqual(params.spec.skillDirs, []);
  assert.ok(params.spec.subagentWithheldTools.includes('send_message'));

  // One that leaves takes nothing with it.
  worker.socket.destroy();
  await later(20);
  assert.equal(host.clients.size, 1);
  assert.equal(router.socket.destroyed, false);
  // The host that goes takes all, and says why.
  const lost = new Promise(resolve => router.socket.once('error', resolve));
  child.stderr.write('last words, api_key=sk-1234567890abcdef1234567890\n');
  await later(5);
  child.emit('exit', 1, null);
  assert.match((await lost).message, /DSH host exited \(code 1/);
  await later(5);
  assert.equal(host.clients.size, 0);
  assert.equal(host.host, null);
});

test('the end of a lost host\'s stderr is in its report, without secrets', async t => {
  const { host, children, logged, spec } = fixture(t);
  const { socket } = await host.connect(spec('worker'));
  socket.on('error', () => {});
  children[0].stderr.write('last words, api_key=sk-1234567890abcdef1234567890\n');
  await later(5);
  children[0].emit('exit', 1, null);
  const [event, data] = logged.at(-1);
  assert.equal(event, 'dsh_host_lost');
  assert.equal(data.sessions, 1);
  assert.match(data.stderr, /last words/);
  assert.doesNotMatch(data.stderr, /1234567890abcdef/);
});

test('a host whose plugin did not load fails waiting sessions at once with DSH\'s reason', async t => {
  let loads = false;
  const { host, children, spec } = fixture(t, { answer: () => (loads ? {} : null) });
  const first = host.connect(spec('router')).then(() => null, error => error);
  await later(20);
  // Other entries that did not activate are DSH\'s business, and a line split
  // across writes is still read whole.
  children[0].stderr.write('dsh: warning: 2 entries did not activate\nskill-office (@deepseek-ai/dsh-skill-office): failed to import: Error: x\novsa-host (/opt/ovsa/index.ts): failed to im');
  await later(20);
  assert.ok(host.host, 'an unrelated entry does not fail the host');
  children[0].stderr.write("port: Error: Cannot find module '@deepseek-ai/dsh-skill-filesystem'\n    at secret-stack-frame (caller.mjs:1:1)\n");
  const error = await first;
  assert.match(error.message, /^DSH did not load the OVSA host plugin: ovsa-host \(\/opt\/ovsa\/index\.ts\): failed to import: Error: Cannot find module '@deepseek-ai\/dsh-skill-filesystem' \(tested DSH releases: \d/);
  assert.doesNotMatch(error.message, /secret-stack-frame/);
  assert.equal(host.host, null);

  // Once it is up, the same line changes nothing.
  loads = true;
  const { socket } = await host.connect(spec('router'));
  assert.equal(children.length, 2);
  children[1].stderr.write('ovsa-host (/opt/ovsa/index.ts): failed to import: Error: late\n');
  await later(20);
  assert.equal(host.host.child, children[1]);
  assert.equal(socket.destroyed, false);
});

test('a DSH release the plugin does not declare support for is named as such', async t => {
  const { host, children, spec } = fixture(t, { answer: () => null });
  const start = host.connect(spec('router'));
  await later(5);
  children[0].stderr.write('dsh: disabling profile plugin row "ovsa-host": Plugin @ov-superagent/dsh-plugin@0.6.0 is incompatible with dsh 0.2.9\n');
  await assert.rejects(start, /did not load the OVSA host plugin: .*incompatible with dsh 0\.2\.9/);
});

test('a host that refuses to listen, or never answers, fails the start', async t => {
  const refused = fixture(t, { answer: () => ({ error: { code: -32603, message: 'preset "ovsa-worker" is invalid' } }) });
  await assert.rejects(refused.host.connect(refused.spec('worker')), /preset "ovsa-worker" is invalid/);
  assert.equal(refused.host.host, null);
  const silent = fixture(t, { answer: () => null });
  await assert.rejects(silent.host.connect(silent.spec('worker'), { timeoutMs: 30 }), /startup timed out/);
  // One that had its whole budget is not worth the next session's: kept, each
  // attempt would keep it alive for another.
  assert.equal(silent.host.host, null);
  assert.deepEqual(silent.children[0].signals, ['SIGKILL']);
  await assert.rejects(silent.host.connect(silent.spec('worker'), { timeoutMs: 30 }), /startup timed out/);
  assert.equal(silent.children.length, 2);
});

test('a host nobody needs is asked to leave, and the next one waits until it has', async t => {
  let leave;
  const { config, host, children, spec } = fixture(t, { leaves: child => { leave = () => child.emit('exit', 0, null); } });
  const { socket } = await host.connect(spec('router'));
  const closed = new Promise(resolve => socket.once('close', resolve));
  socket.destroy();
  await closed;
  const document = dshProfilePatchPath(config);
  fs.mkdirSync(path.dirname(document), { recursive: true });
  fs.writeFileSync(document, '[]');
  const next = host.connect(spec('worker'));
  await later(30);
  assert.equal(children[0].requests.at(-1).method, 'shutdown');
  assert.deepEqual(children[0].signals, []);
  // Leaving, it removes the socket path both hosts use.
  assert.equal(children.length, 1);
  leave();
  await next;
  assert.equal(children.length, 2);
  assert.equal(host.clients.size, 1);

  const stopped = host.close();
  await later(20);
  assert.equal(children[1].requests.at(-1).method, 'shutdown');
  leave();
  await stopped;
});

test('a host that does not leave when asked is killed', async t => {
  const { host, children, spec } = fixture(t, { leaves() {} });
  await host.connect(spec('router'));
  await host.close();
  assert.deepEqual(children[0].signals, ['SIGKILL']);
});

test('changed settings wait for the sessions there are, then get a host of their own', async t => {
  const { config, host, children, spec } = fixture(t);
  const { socket: router } = await host.connect(spec('router'));
  const document = dshProfilePatchPath(config);
  fs.mkdirSync(path.dirname(document), { recursive: true });
  fs.writeFileSync(document, '[]');
  // Active sessions are not interrupted, and new workers can still run on the
  // live host until all sessions drain.
  const { socket: worker } = await host.connect(spec('worker'));
  assert.equal(children.length, 1);
  assert.equal(router.destroyed, false);
  const closed = Promise.all([
    new Promise(resolve => router.once('close', resolve)),
    new Promise(resolve => worker.once('close', resolve)),
  ]);
  router.destroy();
  worker.destroy();
  await closed;
  await host.connect(spec('worker'));
  assert.equal(children.length, 2);
});

test('canReload tracks other live clients and ignores already-destroyed sockets', async t => {
  const { config, host, children, spec } = fixture(t);
  const { socket: router } = await host.connect(spec('router'));
  assert.equal(host.canReload(router), true);
  const { socket: worker } = await host.connect(spec('worker'));
  assert.equal(host.canReload(router), false);
  worker.destroy();
  // Destroyed is synchronous before the async close event fires.
  assert.equal(host.canReload(router), true);
  const document = dshProfilePatchPath(config);
  fs.mkdirSync(path.dirname(document), { recursive: true });
  fs.writeFileSync(document, '[]');
  router.destroy();
  // Reconnecting immediately before close fires must still retire the old host.
  await host.connect(spec('router'));
  assert.equal(children.length, 2);
});

test('a stopped host connects nobody and leaves no socket behind', async t => {
  const { host, spec, dir } = fixture(t);
  const { socket } = await host.connect(spec('router'));
  socket.on('error', () => {});
  await host.close();
  assert.equal(socket.destroyed, true);
  await assert.rejects(host.connect(spec('router')), /DSH host is stopped/);
  assert.equal(fs.existsSync(path.join(dir, 'dsh.sock')), false);
});
