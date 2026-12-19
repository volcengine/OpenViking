// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { describeProcess } from './platform/index.mjs';

// A lock file names the process that holds it, and the lock is held while that
// process runs. "Some process has this pid" is not the same thing: after a
// power cut the number can name another program, or a thread of one (kill()
// accepts a thread id while `ps -p` shows nothing), and a start that took it
// for the holder refused for good. So the record keeps when its writer
// started, and the lock is held only while a process with that pid and that
// start time runs. Linux counts the start time from boot, so the record also
// names the boot.
//
// The command line does not identify the writer: under pm2, argv[1] is pm2's
// ProcessContainerFork.js while the process title (what /proc and ps show) is
// "node <script>". It is only used for a record from an earlier release, which
// has nothing but the pid.

const RETRY_MS = 5_000;        // how long acquire() waits out a writer or a reclaim
const YOUNG_MS = 5_000;        // a record without a pid this young may still be being written
const MUTEX_STALE_MS = 10_000; // a reclaim that died left its directory
const START_SLACK_MS = 2_000;  // ps reports whole seconds

// Our programs, for a record that names only a pid. Windows reports a quoted
// path with backslash separators when a directory in it has a space.
const OURS = /(?:^|\/)(?:packages\/(?:daemon|console)\/src\/(?:main|server)\.mjs|bin\/ov-(?:super)?agent\.mjs)"?$/;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const bootIds = new Map();
function bootId(procRoot) {
  if (!bootIds.has(procRoot)) {
    let id = null;
    try { id = fs.readFileSync(path.join(procRoot, 'sys/kernel/random/boot_id'), 'utf8').trim() || null; } catch {}
    bootIds.set(procRoot, id);
  }
  return bootIds.get(procRoot);
}

// Field 22 of /proc/<pid>/stat is the start time in clock ticks since boot.
function fromProc(pid, procRoot) {
  const file = (name) => path.join(procRoot, String(pid), name);
  let stat;
  try {
    stat = fs.readFileSync(file('stat'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return { state: 'gone' };
    // Only another account's processes are hidden from us (hidepid).
    return { state: error.code === 'EACCES' || error.code === 'EPERM' ? 'foreign' : 'unreadable' };
  }
  let tgid = null;
  try { tgid = Number(/^Tgid:\s*(\d+)/m.exec(fs.readFileSync(file('status'), 'utf8'))?.[1]) || null; } catch {}
  if (tgid && tgid !== pid) return { state: 'thread', tgid };
  let cmdline = null;
  try { cmdline = fs.readFileSync(file('cmdline'), 'utf8').split('\0').filter(Boolean); } catch {}
  const startTicks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) || null;
  return { state: 'running', startTicks, cmdline };
}

function signalAnswers(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// What this process writes into a lock: enough for inspect() to tell it from
// whatever gets its pid next.
export function processIdentity({ procRoot = '/proc' } = {}) {
  const self = fs.existsSync(procRoot) ? fromProc(process.pid, procRoot) : null;
  return {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: new Date().toISOString(),
    bootId: bootId(procRoot) ?? undefined,
    startTicks: self?.startTicks ?? undefined,
    startMs: Math.round(performance.timeOrigin),
  };
}

// What a lock file says about itself. `state` is
//   free    - no file
//   live    - the process that wrote it still runs
//   stale   - nothing that wrote it runs any more; safe to remove
//   unknown - cannot be told (a record being written, a pid with no identity
//             to check)
// and `reason` the evidence, for a log line or `ovsa status`.
export function inspect(lockPath, { procRoot = '/proc', hostname = os.hostname(), now = Date.now(), describe = describeProcess } = {}) {
  let info;
  try {
    info = fs.lstatSync(lockPath);
  } catch (error) {
    return error.code === 'ENOENT' ? { state: 'free', reason: 'no-lock-file' } : { state: 'unknown', reason: 'lock-unreadable' };
  }
  if (!info.isFile()) return { state: 'unknown', reason: 'lock-not-a-regular-file' };
  let record = null;
  try { record = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
  const pid = Number(record?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    // Where the filesystem has no hard links the file exists a moment before
    // its content does (createExclusive).
    return now - info.mtimeMs < YOUNG_MS
      ? { state: 'unknown', reason: 'record-being-written' }
      : { state: 'stale', reason: 'record-unreadable' };
  }
  const verdict = (state, reason, extra) => ({ state, reason, record, ...extra });
  const boot = bootId(procRoot);
  // Another hostname is a record from before the machine was renamed (or from
  // another machine sharing the directory, which SQLite does not support);
  // the same boot means it was renamed while the writer ran.
  if (record.hostname && record.hostname !== hostname && !(boot && record.bootId === boot)) {
    return verdict('stale', 'written-on-another-host');
  }
  if (boot && record.bootId && record.bootId !== boot) return verdict('stale', 'lock-from-an-earlier-boot');
  // Without /proc (macOS, Windows) the OS reports the start in wall-clock time.
  const found = fs.existsSync(procRoot) ? fromProc(pid, procRoot) : describe(pid);
  if (found.state === 'gone') return verdict('stale', 'pid-gone');
  if (found.state === 'thread') return verdict('stale', 'pid-is-a-thread', { tgid: found.tgid });
  if (found.state === 'foreign') return verdict('stale', 'pid-belongs-to-another-user');
  if (found.state === 'running') {
    if (record.startTicks && found.startTicks) {
      return record.startTicks === found.startTicks
        ? verdict('live', 'same-process-same-boot')
        : verdict('stale', 'pid-recycled');
    }
    if (record.startMs && found.startMs) {
      return Math.abs(record.startMs - found.startMs) <= START_SLACK_MS
        ? verdict('live', 'same-process-same-boot')
        : verdict('stale', 'pid-recycled');
    }
    // A record from an earlier release has only the pid. If that is this very
    // process, an earlier process had it (a container restart, a boot that
    // hands out pids in the same order); otherwise the command line decides.
    if (pid === process.pid) return verdict('stale', 'pid-recycled');
    if (found.cmdline) {
      return found.cmdline.some((arg) => OURS.test(arg.replaceAll('\\', '/')))
        ? verdict('live', 'same-program-this-boot')
        : verdict('stale', 'pid-runs-another-program');
    }
  }
  return signalAnswers(pid) ? verdict('unknown', 'alive-without-identity') : verdict('stale', 'pid-gone');
}

// The record appears complete or not at all: write it to a file of its own,
// then hard-link that into place, which fails with EEXIST exactly like O_EXCL.
function createExclusive(lockPath, record) {
  const data = JSON.stringify(record);
  const staged = `${lockPath}.${process.pid}.${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(staged, data, { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(staged, lockPath);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    // No hard links here (exFAT, some network mounts): O_EXCL, and inspect()
    // waits out the moment in which the file is still empty.
    try {
      fs.writeFileSync(lockPath, data, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (fallbackError) {
      if (fallbackError.code === 'EEXIST') return false;
      throw fallbackError;
    }
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

// One reclaim at a time (mkdir is atomic), deciding again under it: of two
// starters that saw the same stale record, the second would otherwise remove
// the lock the first one just took.
function reclaim(lockPath, options) {
  const mutex = `${lockPath}.reclaim`;
  try {
    fs.mkdirSync(mutex);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      if (Date.now() - fs.statSync(mutex).mtimeMs > MUTEX_STALE_MS) fs.rmdirSync(mutex);
    } catch {}
    return false;
  }
  try {
    if (inspect(lockPath, options).state !== 'stale') return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } finally {
    try { fs.rmdirSync(mutex); } catch {}
  }
}

// Released when the holder exits, whatever way it exits: a start that failed
// after taking the lock used to leave it for the next start to trip over.
const heldLocks = new Set();
let exitHook = false;

const lockError = (code, message, verdict) => Object.assign(new Error(message), { code, decision: verdict });

export class InstanceLock {
  constructor(lockPath, options = {}) {
    this.lockPath = lockPath;
    this.options = options;
    this.held = false;
    this.record = null;
  }

  // Returns null, or the stale verdict of the lock it replaced, for the log.
  acquire() {
    const { retryMs = RETRY_MS } = this.options;
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + retryMs;
    let replaced = null;
    for (;;) {
      const record = processIdentity(this.options);
      if (createExclusive(this.lockPath, record)) {
        this.record = record;
        this.held = true;
        heldLocks.add(this);
        if (!exitHook) {
          exitHook = true;
          process.once('exit', () => { for (const lock of heldLocks) lock.release(); });
        }
        return replaced;
      }
      const verdict = inspect(this.lockPath, this.options);
      const holder = verdict.record?.pid ? `pid ${verdict.record.pid}, ` : '';
      if (verdict.state === 'live') {
        throw lockError('lock_held', `another ov-superagent instance is running (${holder}started `
          + `${verdict.record.startedAt ?? 'at an unknown time'}): ${this.lockPath}`, verdict);
      }
      if (verdict.state === 'stale' && reclaim(this.lockPath, this.options)) {
        replaced = verdict;
        continue;
      }
      if (verdict.state === 'unknown' && verdict.reason !== 'record-being-written') {
        throw lockError('lock_unavailable', `cannot tell whether ${this.lockPath} is held (${holder}${verdict.reason}); `
          + 'remove it if no instance is running', verdict);
      }
      if (Date.now() >= deadline) {
        throw lockError('lock_unavailable', `could not take ${this.lockPath} (${holder}${verdict.reason})`, verdict);
      }
      sleepSync(50);
    }
  }

  // Only our own record goes: one that replaced it belongs to someone else.
  release() {
    if (!this.held) return;
    this.held = false;
    heldLocks.delete(this);
    try {
      const current = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
      if (current.pid === this.record.pid && current.startedAt === this.record.startedAt) fs.unlinkSync(this.lockPath);
    } catch {}
  }

  // `ovsa lock --break`: remove a lock nothing provably holds, and say why.
  static breakStale(lockPath, options = {}) {
    const verdict = inspect(lockPath, options);
    if (verdict.state === 'stale' || verdict.state === 'unknown') fs.rmSync(lockPath, { force: true });
    return verdict;
  }
}
