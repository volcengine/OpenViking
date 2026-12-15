// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { InstanceLock, inspect } from '../src/lock.mjs';

const SELF = path.resolve(import.meta.dirname, '..', 'src', 'lock.mjs');
const linux = process.platform === 'linux';
const windows = process.platform === 'win32';

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-lock-'));
  const procRoot = path.join(dir, 'proc');
  fs.mkdirSync(path.join(procRoot, 'sys/kernel/random'), { recursive: true });
  fs.writeFileSync(path.join(procRoot, 'sys/kernel/random/boot_id'), 'boot-now\n');
  return { dir, procRoot, lockPath: path.join(dir, 'data', 'daemon.lock') };
}

// A /proc/<pid> the lock reads the way it reads the real one.
function fakeProcess(procRoot, pid, { startTicks = 100, tgid = pid, cmdline = ['/usr/sbin/cron'] } = {}) {
  const dir = path.join(procRoot, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  const fields = new Array(40).fill('0');
  fields[19] = String(startTicks);
  fs.writeFileSync(path.join(dir, 'stat'), `${pid} (node) ${fields.join(' ')}\n`);
  fs.writeFileSync(path.join(dir, 'status'), `Name:\tnode\nTgid:\t${tgid}\nPid:\t${pid}\n`);
  fs.writeFileSync(path.join(dir, 'cmdline'), `${cmdline.join('\0')}\0`);
}

function put(lockPath, record, { ageMs = 60_000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, typeof record === 'string' ? record : JSON.stringify(record));
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(lockPath, when, when);
}

const record = (over = {}) => ({
  pid: 4242, hostname: os.hostname(), startedAt: '2026-12-12T16:58:03.000Z', bootId: 'boot-now', startTicks: 100, ...over,
});
// What a release before this one wrote.
const oldRecord = { pid: 4242, hostname: os.hostname(), startedAt: '2026-11-01T00:00:00.000Z' };
// What /proc shows for a process pm2 started: its title, not its argv.
const underPm2 = ['node /opt/ovsa/packages/console/src/main.mjs'];

test('a lock is judged by the process that wrote it', async (t) => {
  const cases = [
    ['its pid is gone', record({ pid: 999_999 }), null, 'stale', 'pid-gone'],
    ['it is from an earlier boot', record({ bootId: 'boot-before' }), {}, 'stale', 'lock-from-an-earlier-boot'],
    ['its pid started at another time', record(), { startTicks: 777 }, 'stale', 'pid-recycled'],
    ['its pid is the same process', record(), { cmdline: underPm2 }, 'live', 'same-process-same-boot'],
    ['its pid is now a thread', oldRecord, { tgid: 4237, cmdline: underPm2 }, 'stale', 'pid-is-a-thread'],
    ['an old record names one of our programs', oldRecord, { cmdline: underPm2 }, 'live', 'same-program-this-boot'],
    ['an old record names another program', oldRecord, {}, 'stale', 'pid-runs-another-program'],
    ['an old record names this very pid', { ...oldRecord, pid: process.pid }, { cmdline: underPm2 }, 'stale', 'pid-recycled'],
    ['another hostname wrote it', record({ hostname: 'raspberrypi', bootId: 'boot-before' }), {}, 'stale', 'written-on-another-host'],
    ['the host was renamed while it ran', record({ hostname: 'raspberrypi' }), {}, 'live', 'same-process-same-boot'],
    ['it was left empty', '', null, 'stale', 'record-unreadable'],
  ];
  for (const [name, written, proc, state, reason] of cases) {
    await t.test(name, () => {
      const { lockPath, procRoot } = workspace();
      if (proc) fakeProcess(procRoot, written.pid, proc);
      put(lockPath, written);
      assert.deepEqual([inspect(lockPath, { procRoot }).state, inspect(lockPath, { procRoot }).reason], [state, reason]);
      const lock = new InstanceLock(lockPath, { procRoot });
      if (state === 'live') {
        assert.throws(() => lock.acquire(), { code: 'lock_held', message: /another ov-superagent instance is running \(pid 4242/ });
        assert.deepEqual(fs.readFileSync(lockPath, 'utf8'), JSON.stringify(written), 'a live lock is not touched');
      } else {
        assert.equal(lock.acquire().reason, reason);
        assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
        lock.release();
      }
    });
  }
});

test('an old record recognizes a Windows path with backslashes and spaces', () => {
  const { dir, lockPath } = workspace();
  const noProc = path.join(dir, 'no-proc');
  const described = (cmdline) => ({ state: 'running', startMs: 1, cmdline });
  const holders = [
    ['C:\\Program Files\\nodejs\\node.exe', '"C:\\Users\\John', 'Doe\\.ov-superagent\\releases\\x\\packages\\daemon\\src\\main.mjs"'],
    ['C:\\Program Files\\nodejs\\node.exe', 'D:\\OpenViking\\superagent\\packages\\console\\src\\main.mjs'],
    ['C:\\Program Files\\nodejs\\node.exe', 'D:\\OpenViking\\superagent\\bin\\ov-superagent.mjs'],
  ];
  for (const cmdline of holders) {
    put(lockPath, oldRecord);
    const options = { procRoot: noProc, describe: () => described(cmdline) };
    assert.deepEqual([inspect(lockPath, options).state, inspect(lockPath, options).reason], ['live', 'same-program-this-boot']);
    assert.throws(() => new InstanceLock(lockPath, options).acquire(), { code: 'lock_held' });
  }
  put(lockPath, oldRecord);
  const other = { procRoot: noProc, describe: () => described(['C:\\Windows\\System32\\notepad.exe']) };
  assert.equal(inspect(lockPath, other).reason, 'pid-runs-another-program');
});

test('a lock being written right now is waited for, not taken', () => {
  const { lockPath, procRoot } = workspace();
  put(lockPath, '', { ageMs: 0 });
  assert.equal(inspect(lockPath, { procRoot }).reason, 'record-being-written');
  assert.throws(() => new InstanceLock(lockPath, { procRoot, retryMs: 150 }).acquire(), { code: 'lock_unavailable' });
  assert.ok(fs.existsSync(lockPath));
});

test('a lock is taken, names this process and goes on release', () => {
  const { lockPath } = workspace();
  const lock = new InstanceLock(lockPath);
  assert.equal(lock.acquire(), null);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  assert.equal(inspect(lockPath).state, 'live');
  // Released by someone else and taken over: that lock is not ours to remove.
  const other = record({ pid: process.pid + 1 });
  put(lockPath, other);
  lock.release();
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, other.pid);
  fs.rmSync(lockPath);
  lock.acquire();
  lock.release();
  assert.equal(inspect(lockPath).state, 'free');
});

// A process that holds the lock until told to go, with the title pm2 gives it.
function holder(t, dir, lockPath, { title = true, exit = false } = {}) {
  const script = path.join(dir, 'holder.mjs');
  fs.writeFileSync(script, `
import { InstanceLock } from ${JSON.stringify(SELF)};
new InstanceLock(${JSON.stringify(lockPath)}).acquire();
${title ? `process.title = ${JSON.stringify(`node ${path.join(dir, 'packages/daemon/src/main.mjs')}`)};` : ''}
${exit ? 'process.exit(1);' : "process.stdout.write('held\\n'); setInterval(() => {}, 1e6);"}
`);
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  return new Promise((resolve) => {
    child.stdout.once('data', () => resolve(child));
    child.once('exit', (code) => resolve(code));
  });
}

test('a lock held by a running process under pm2 keeps a second start out', { skip: windows && 'spawns node on the real OS' }, async (t) => {
  const { dir, lockPath } = workspace();
  const child = await holder(t, dir, lockPath);
  assert.equal(inspect(lockPath).state, 'live');
  // Where there is no /proc, the start time ps reports decides.
  const noProc = { procRoot: path.join(dir, 'no-proc') };
  assert.equal(inspect(lockPath, noProc).state, 'live');
  const written = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  put(lockPath, { ...written, startMs: written.startMs - 3_600_000 });
  assert.equal(inspect(lockPath, noProc).reason, 'pid-recycled');
  put(lockPath, written);
  assert.throws(() => new InstanceLock(lockPath).acquire(), { code: 'lock_held', message: new RegExp(`pid ${child.pid}`) });
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(new InstanceLock(lockPath).acquire().reason, 'pid-gone');
});

test('a process that exits without releasing leaves no lock behind', { skip: windows && 'spawns node on the real OS' }, async (t) => {
  const { dir, lockPath } = workspace();
  assert.equal(await holder(t, dir, lockPath, { title: false, exit: true }), 1);
  assert.ok(!fs.existsSync(lockPath));
});

test('a thread id of a running process is not its holder', { skip: !linux && 'reads the real /proc' }, async (t) => {
  const { lockPath } = workspace();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  let tid;
  for (let attempt = 0; attempt < 50 && !tid; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    try { tid = fs.readdirSync(`/proc/${child.pid}/task`).map(Number).find((id) => id !== child.pid); } catch {}
  }
  process.kill(tid, 0); // what the old check took for a running holder
  put(lockPath, { ...oldRecord, pid: tid });
  assert.equal(new InstanceLock(lockPath).acquire().reason, 'pid-is-a-thread');
});

test('many starters never hold it at once', { skip: windows && 'spawns six node processes' }, async () => {
  const { dir, lockPath } = workspace();
  const trace = path.join(dir, 'trace.log');
  const script = path.join(dir, 'starter.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { InstanceLock } from ${JSON.stringify(SELF)};
const lock = new InstanceLock(${JSON.stringify(lockPath)});
for (;;) {
  try { lock.acquire(); break; } catch (error) {
    if (error.code !== 'lock_held') throw error;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
fs.appendFileSync(${JSON.stringify(trace)}, '+');
await new Promise((resolve) => setTimeout(resolve, 30));
fs.appendFileSync(${JSON.stringify(trace)}, '-');
lock.release();
`);
  const codes = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
    spawn(process.execPath, [script], { stdio: 'inherit' }).once('exit', resolve);
  })));
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
  assert.equal(fs.readFileSync(trace, 'utf8'), '+-'.repeat(6));
});

test('breakStale removes a lock nothing holds, never a live one', () => {
  const { lockPath, procRoot } = workspace();
  fakeProcess(procRoot, 4242);
  put(lockPath, record());
  assert.equal(InstanceLock.breakStale(lockPath, { procRoot }).state, 'live');
  assert.ok(fs.existsSync(lockPath));
  put(lockPath, record({ pid: 999_999 }));
  assert.equal(InstanceLock.breakStale(lockPath, { procRoot }).reason, 'pid-gone');
  assert.ok(!fs.existsSync(lockPath));
});
