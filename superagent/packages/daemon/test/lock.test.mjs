// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { InstanceLock, bootIdentity, inspect } from '../src/lock.mjs';

const SELF = path.resolve(import.meta.dirname, '..', 'src', 'lock.mjs');
const linux = process.platform === 'linux';
const windows = process.platform === 'win32';

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-lock-'));
  const procRoot = path.join(dir, 'proc');
  fs.mkdirSync(path.join(procRoot, 'sys/kernel/random'), { recursive: true });
  fs.writeFileSync(path.join(procRoot, 'sys/kernel/random/boot_id'), 'boot-current\n');
  return { dir, procRoot, lockPath: path.join(dir, 'data', 'daemon.lock') };
}

// A minimal /proc/<pid> the lock reads the way it reads the real one.
function fakeProcess(procRoot, pid, { startTicks = 100, cmdline = ['/usr/bin/something'], tgid } = {}) {
  const dir = path.join(procRoot, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  if (tgid !== undefined) fs.writeFileSync(path.join(dir, 'status'), `Name:\tnode\nTgid:\t${tgid}\nPid:\t${pid}\n`);
  const rest = new Array(40).fill('0');
  rest[0] = 'S';
  rest[19] = String(startTicks);
  fs.writeFileSync(path.join(dir, 'stat'), `${pid} (proc ${pid}) ${rest.join(' ')}\n`);
  fs.writeFileSync(path.join(dir, 'cmdline'), `${cmdline.join('\0')}\0`);
}

function put(lockPath, record, { ageMs = 0 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, typeof record === 'string' ? record : JSON.stringify(record));
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(lockPath, when, when);
  }
}

const record = (over = {}) => ({
  version: 2,
  pid: 4242,
  uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
  startTicks: 100,
  bootId: 'boot-current',
  entry: SELF,
  hostname: os.hostname(),
  startedAt: '2026-12-12T16:58:03.000Z',
  ...over,
});

test('a free lock is taken and released, and the record names this process', () => {
  const { lockPath } = workspace();
  const lock = new InstanceLock(lockPath);
  assert.equal(inspect(lockPath).state, 'free');
  assert.equal(lock.acquire(), null);
  const written = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(written.pid, process.pid);
  assert.equal(written.hostname, os.hostname());
  assert.equal(inspect(lockPath).state, 'live');
  lock.release();
  assert.equal(inspect(lockPath).state, 'free');
});

test('a lock whose pid is gone is reclaimed, and the reason is kept next to it', () => {
  const { lockPath, procRoot } = workspace();
  put(lockPath, record({ pid: 999_999 }));
  const decision = new InstanceLock(lockPath, { procRoot }).acquire();
  assert.equal(decision.state, 'stale');
  assert.equal(decision.reason, 'pid-gone');
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  const kept = fs.readFileSync(`${lockPath}.reclaimed`, 'utf8').trim().split('\n');
  assert.equal(JSON.parse(kept.at(-1)).reason, 'pid-gone');
});

test('a lock from an earlier boot is stale even when its pid is alive now', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, process.pid, { startTicks: 100, cmdline: [process.argv[1] ?? SELF] });
  put(lockPath, record({ pid: process.pid, bootId: 'boot-before-the-power-cut', entry: process.argv[1] ?? SELF }));
  const decision = inspect(lockPath, { procRoot });
  assert.equal(decision.state, 'stale');
  assert.equal(decision.reason, 'lock-from-an-earlier-boot');
});

test('a recycled pid that now runs another program is stale', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, 4242, { startTicks: 777, cmdline: ['/usr/sbin/cron'] });
  put(lockPath, record({ startTicks: 100 }));
  const decision = inspect(lockPath, { procRoot });
  assert.equal(decision.state, 'stale');
  assert.equal(decision.reason, 'pid-recycled');
  new InstanceLock(lockPath, { procRoot }).acquire();
});

test('the same pid with a different command line is stale', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, 4242, { startTicks: 100, cmdline: ['/usr/sbin/cron'] });
  put(lockPath, record({ startTicks: 100 }));
  assert.equal(inspect(lockPath, { procRoot }).reason, 'pid-runs-another-program');
});

test('a lock held by another account is stale, not "running"', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, process.pid, { startTicks: 100, cmdline: [process.argv[1] ?? SELF] });
  put(lockPath, record({ pid: process.pid, uid: 65_000, entry: process.argv[1] ?? SELF }));
  assert.equal(inspect(lockPath, { procRoot }).reason, 'pid-belongs-to-another-user');
});

test('a live instance of this program blocks a second one, with the evidence', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, process.pid, { startTicks: 9_999, cmdline: [process.argv[1] ?? SELF] });
  put(lockPath, record({ pid: process.pid, startTicks: 9_999, entry: process.argv[1] ?? SELF }));
  const second = new InstanceLock(lockPath, { procRoot, deadlineMs: 50 });
  assert.throws(() => second.acquire(), (error) => {
    assert.equal(error.code, 'lock_held');
    assert.match(error.message, /another ov-superagent instance is running \(pid \d+/);
    assert.equal(error.decision.reason, 'same-process-same-boot');
    assert.ok(!fs.existsSync(`${lockPath}.reclaimed`), 'a live lock is not touched');
    return true;
  });
});

test('on this machine two instances of the program exclude each other', { skip: !linux && 'reads the real /proc' }, () => {
  const { lockPath } = workspace();
  const first = new InstanceLock(lockPath);
  first.acquire();
  try {
    assert.equal(inspect(lockPath).reason, 'same-process-same-boot');
    assert.throws(() => new InstanceLock(lockPath, { deadlineMs: 50 }).acquire(), /another ov-superagent instance is running/);
  } finally {
    first.release();
  }
});

test('a record from an earlier release is respected while its pid runs one of our programs', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, 4242, { startTicks: 100, cmdline: ['node', '/opt/0.5.8/packages/daemon/src/main.mjs'] });
  put(lockPath, { pid: 4242, hostname: os.hostname(), startedAt: '2026-11-01T00:00:00.000Z' });
  const decision = inspect(lockPath, { procRoot });
  assert.equal(decision.state, 'live');
  assert.equal(decision.reason, 'same-program-this-boot');
});

test('a record from an earlier release whose live pid is not one of ours is stale', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, 4242, { startTicks: 100, cmdline: ['/usr/sbin/cron', '-f'] });
  put(lockPath, { pid: 4242, hostname: os.hostname(), startedAt: '2026-11-01T00:00:00.000Z' });
  assert.equal(inspect(lockPath, { procRoot }).reason, 'pid-runs-another-program');
});

test('a pid that now names a thread of one of our programs is stale', () => {
  const { lockPath, procRoot } = workspace();
  // After a power cut the old number can come back as a thread id: kill(n, 0)
  // succeeds, `ps -p n` shows nothing, and the cmdline is the whole process's.
  fakeProcess(procRoot, 4242, { tgid: 4237, startTicks: 100, cmdline: ['node', '/opt/0.5.8/packages/console/src/main.mjs'] });
  put(lockPath, { pid: 4242, hostname: os.hostname(), startedAt: '2026-11-01T00:00:00.000Z' });
  const decision = inspect(lockPath, { procRoot });
  assert.equal(decision.state, 'stale');
  assert.equal(decision.reason, 'pid-is-a-thread');
  assert.equal(decision.tgid, 4237);
});

test('a real thread id of a running console is reclaimed', { skip: !linux && 'reads the real /proc' }, async () => {
  const { dir, lockPath } = workspace();
  const program = path.join(dir, 'packages', 'console', 'src', 'main.mjs');
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.writeFileSync(program, 'setInterval(() => {}, 1e6);\n');
  const child = spawn(process.execPath, [program], { stdio: 'ignore' });
  try {
    let tid;
    for (let attempt = 0; attempt < 50 && !tid; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try { tid = fs.readdirSync(`/proc/${child.pid}/task`).map(Number).find((id) => id !== child.pid); } catch {}
    }
    assert.ok(tid, 'node runs more than one thread');
    process.kill(tid, 0); // what the old check took for "running"
    put(lockPath, { pid: tid, hostname: os.hostname(), startedAt: '2026-11-01T00:00:00.000Z' });
    const decision = new InstanceLock(lockPath).acquire();
    assert.equal(decision.reason, 'pid-is-a-thread');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  } finally {
    child.kill();
  }
});

test('a record from another hostname is stale unless it is from this very boot', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, process.pid, { startTicks: 9_999, cmdline: [process.argv[1] ?? SELF] });
  put(lockPath, record({ pid: process.pid, startTicks: 9_999, entry: process.argv[1] ?? SELF, hostname: 'raspberrypi', bootId: 'boot-before' }));
  assert.equal(inspect(lockPath, { procRoot }).reason, 'written-on-another-host');
  // Renamed while the writer kept running: the process decides, not the name.
  put(lockPath, record({ pid: process.pid, startTicks: 9_999, entry: process.argv[1] ?? SELF, hostname: 'raspberrypi' }));
  assert.equal(inspect(lockPath, { procRoot }).state, 'live');
});

test('an empty lock being written right now is not stolen', () => {
  const { lockPath, procRoot } = workspace();
  put(lockPath, '');
  assert.equal(inspect(lockPath, { procRoot }).reason, 'record-being-written');
  const lock = new InstanceLock(lockPath, { procRoot, deadlineMs: 150 });
  assert.throws(() => lock.acquire(), (error) => {
    assert.equal(error.code, 'lock_unavailable');
    assert.equal(error.decision.reason, 'record-being-written');
    return true;
  });
  assert.ok(fs.existsSync(lockPath), 'a half-written record may belong to a live writer');
});

test('an empty lock left behind by a crash is reclaimed', () => {
  const { lockPath, procRoot } = workspace();
  put(lockPath, '', { ageMs: 60_000 });
  assert.equal(new InstanceLock(lockPath, { procRoot }).acquire().reason, 'record-unreadable');
});

test('release does not remove a lock another instance took over', () => {
  const { lockPath, procRoot } = workspace();
  const lock = new InstanceLock(lockPath, { procRoot });
  lock.acquire();
  const other = record({ pid: process.pid + 1, startedAt: '2026-12-12T17:00:00.000Z' });
  put(lockPath, other);
  lock.release();
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).startedAt, other.startedAt);
});

test('a process that exits without releasing leaves no lock behind', async () => {
  const { dir, lockPath, procRoot } = workspace();
  const script = path.join(dir, 'packages/daemon/src/main.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `
import { InstanceLock } from ${JSON.stringify(SELF)};
new InstanceLock(${JSON.stringify(lockPath)}, { procRoot: ${JSON.stringify(procRoot)} }).acquire();
process.exit(1);
`);
  const code = await new Promise((resolve) => {
    spawn(process.execPath, [script], { stdio: 'ignore' }).once('exit', resolve);
  });
  assert.equal(code, 1);
  assert.ok(!fs.existsSync(lockPath), 'the exit hook released it');
  new InstanceLock(lockPath, { procRoot }).acquire();
});

test('many starters cannot hold it at once', { skip: windows && 'spawns six node processes on the real /proc' }, async () => {
  const { dir, lockPath } = workspace();
  const trace = path.join(dir, 'trace.log');
  // A script file, so each starter's argv[1] is the same entry: what an
  // installed release looks like to the lock.
  const script = path.join(dir, 'packages/daemon/src/main.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { InstanceLock } from ${JSON.stringify(SELF)};
const lock = new InstanceLock(${JSON.stringify(lockPath)}, { deadlineMs: 8000, waitForHolderMs: 8000 });
lock.acquire();
fs.appendFileSync(${JSON.stringify(trace)}, 'start ' + process.pid + '\\n');
await new Promise((r) => setTimeout(r, 60));
fs.appendFileSync(${JSON.stringify(trace)}, 'end ' + process.pid + '\\n');
lock.release();
`);
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('exit', (code) => resolve({ code, stderr }));
  });
  const results = await Promise.all(Array.from({ length: 6 }, run));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => line.split(' '));
  assert.equal(events.length, 12);
  let held = 0;
  let peak = 0;
  for (const [kind] of events) {
    held += kind === 'start' ? 1 : -1;
    assert.ok(held >= 0, `overlapping releases: ${JSON.stringify(events)}`);
    peak = Math.max(peak, held);
  }
  assert.equal(peak, 1, `two starters held it at once: ${JSON.stringify(events)}`);
  assert.equal(new Set(events.filter(([kind]) => kind === 'start').map(([, pid]) => pid)).size, 6);
});

test('breakStale removes the file and reports what it said', () => {
  const { lockPath, procRoot } = workspace();
  put(lockPath, record({ pid: 999_999 }));
  assert.equal(InstanceLock.breakStale(lockPath, { procRoot }).reason, 'pid-gone');
  assert.ok(!fs.existsSync(lockPath));
  assert.equal(bootIdentity(procRoot), 'boot-current');
});
