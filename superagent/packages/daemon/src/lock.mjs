// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// The lock file names the process that holds it. Deciding whether that process
// is still there is not `process.kill(pid, 0)`: that answers "some process has
// this pid", which after a power cut is a different program, a zombie, or a
// process of another user (EPERM, which the old check counted as alive). A
// record that lies about being held is worse than no lock at all: the instance
// refuses to start and no later start ever reconsiders.
//
// So the record carries what is needed to recognise the writer: the boot it ran
// in, its uid, its start time (pid plus start time names one process for the
// whole boot), and the entry point it runs. Anything the record cannot prove is
// stale, and a stale lock is reclaimed instead of refusing to start.

const RECORD_VERSION = 2;
const DEFAULT_DEADLINE_MS = 5_000;      // acquire retries a reclaim race until then
const DEFAULT_FRESH_RECORD_MS = 5_000;  // a record this young may be half written
const DEFAULT_MUTEX_STALE_MS = 10_000;  // a reclaim that died left its directory

const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
};

const bootCache = new Map();

// The same value for every process of this boot, a different one after a
// restart. Linux has it in /proc; elsewhere the OS has to be asked.
export function bootIdentity(procRoot = '/proc') {
  if (bootCache.has(procRoot)) return bootCache.get(procRoot);
  let value = null;
  try {
    value = fs.readFileSync(path.join(procRoot, 'sys/kernel/random/boot_id'), 'utf8').trim();
  } catch {}
  if (!value) {
    try {
      value = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 2_000 }).trim() || null;
    } catch {}
  }
  if (!value) {
    try {
      value = execFileSync('powershell', ['-NoProfile', '-Command',
        '(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString("o")'],
      { encoding: 'utf8', timeout: 3_000 }).trim() || null;
    } catch {}
  }
  // Without it the boot check is skipped; the process checks still run, so this
  // costs one class of evidence and never correctness.
  bootCache.set(procRoot, value);
  return value;
}

const entryPoint = () => {
  const argv1 = process.argv[1];
  if (!argv1) return null;
  try { return fs.realpathSync(argv1); } catch { return path.resolve(argv1); }
};

// `starttime` is field 22 of /proc/<pid>/stat, in clock ticks since boot: with
// the pid it names one process for the lifetime of the boot, however many pids
// are handed out again. The uid comes from the /proc/<pid> directory itself.
function readProcSignature(pid, procRoot) {
  const dir = path.join(procRoot, String(pid));
  let info;
  try {
    info = fs.lstatSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'gone' };
    if (error.code === 'EACCES' || error.code === 'EPERM') return { state: 'denied' };
    return { state: 'unreadable' };
  }
  let stat;
  try {
    stat = fs.readFileSync(path.join(dir, 'stat'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'gone' };
    if (error.code === 'EACCES' || error.code === 'EPERM') return { state: 'denied' };
    return { state: 'no-procfs', uid: info.uid };
  }
  const rest = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  const startTicks = Number(rest[19]);
  // /proc/<n> also answers for a thread id, though no listing shows it: `ps -p`
  // finds nothing while kill(n, 0) succeeds. A lock is written by a process, so
  // a number that now names a thread of some other process is not its writer.
  let tgid = null;
  try {
    tgid = Number(/^Tgid:\s*(\d+)/m.exec(fs.readFileSync(path.join(dir, 'status'), 'utf8'))?.[1]);
  } catch {}
  if (Number.isSafeInteger(tgid) && tgid > 0 && tgid !== pid) return { state: 'thread', uid: info.uid, tgid };
  let cmdline = null;
  try {
    cmdline = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8').split('\0').filter(Boolean);
  } catch {}
  return {
    state: 'present',
    uid: info.uid,
    startTicks: Number.isSafeInteger(startTicks) && startTicks > 0 ? startTicks : null,
    cmdline,
  };
}

const sameUser = (a, b) => a === undefined || b === undefined || a === b;

// The programs that take one of these locks. A record from a release that
// predates this file carries no entry point, so its command line is what
// decides whether the pid it names can be one of ours at all.
const OVSA_ENTRY = /(?:^|\/)(?:packages\/(?:daemon|console)\/src\/(?:main|server)\.mjs|bin\/ov-(?:super)?agent\.mjs)$/;
const knownProgram = (cmdline) => cmdline?.some((arg) => OVSA_ENTRY.test(arg)) ?? null;

function runsEntry(signature, entry) {
  if (!entry || !signature.cmdline?.length) return null;
  let real = entry;
  try { real = fs.realpathSync(entry); } catch {}
  return signature.cmdline.some((arg) => {
    if (arg === entry || arg === real) return true;
    try { return fs.realpathSync(arg) === real; } catch { return false; }
  });
}

// Without /proc the same two facts come from the OS: which program the pid runs
// and when it started. Slower, and only used while a lock is in the way.
function readForeignSignature(pid) {
  if (process.platform === 'darwin') {
    let out;
    try {
      out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], { encoding: 'utf8', timeout: 3_000 }).trim();
    } catch (error) {
      return { state: `${error.stdout ?? ''}`.trim() ? 'unreadable' : 'gone' };
    }
    if (!out) return { state: 'gone' };
    // lstart is fixed width: "Wed Dec 10 17:12:00 2026" then the command.
    const match = /^(.*?\d{4})\s+(.*)$/s.exec(out);
    const startMs = match ? Date.parse(match[1]) : NaN;
    return {
      state: 'present',
      startMs: Number.isFinite(startMs) ? startMs : null,
      cmdline: match ? match[2].split(/\s+/) : out.split(/\s+/),
    };
  }
  if (process.platform === 'win32') {
    let out;
    try {
      out = execFileSync('powershell', ['-NoProfile', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; `
        + 'if ($p) { "{0}|{1}" -f $p.CreationDate.ToUniversalTime().ToString("o"), $p.CommandLine }'],
      { encoding: 'utf8', timeout: 5_000 }).trim();
    } catch {
      return { state: 'unreadable' };
    }
    if (!out) return { state: 'gone' };
    const [created, command = ''] = out.split('|');
    const startMs = Date.parse(created);
    return {
      state: 'present',
      startMs: Number.isFinite(startMs) ? startMs : null,
      cmdline: command.trim().split(/\s+/).filter(Boolean),
    };
  }
  return { state: 'unreadable' };
}

// Alive, but with nothing to compare the pid against: the signal is all there
// is, and a recycled pid looks the same as the writer.
function signalOnly(pid, base, record) {
  let alive = false;
  let code = null;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    code = error.code;
    alive = error.code === 'EPERM';
    if (!alive && error.code !== 'ESRCH') {
      return { state: 'unknown', reason: `signal-check-failed:${error.code}`, ...base, pid };
    }
  }
  if (!alive) return { state: 'stale', reason: 'pid-gone', ...base, pid };
  // Our locks are only ever written by our own account, so a pid the signal
  // refuses to touch is not our instance, however alive it is.
  if (code === 'EPERM' && record.uid !== undefined
    && typeof process.getuid === 'function' && record.uid !== process.getuid()) {
    return { state: 'stale', reason: 'pid-belongs-to-another-user', ...base, pid };
  }
  return { state: 'unknown', reason: 'alive-without-identity', ...base, pid };
}

// What a lock file says about itself. `state`:
//   free    - no file
//   stale   - no process of ours can be holding it; safe to reclaim
//   live    - the process that wrote it is provably still running
//   unknown - cannot be decided yet (half-written record, a reclaim in
//             progress, a file this account may not read)
// `reason` names the evidence either way, and is what a log line or
// `ovsa status` shows.
export function inspect(lockPath, {
  procRoot = '/proc',
  hostname = os.hostname(),
  now = Date.now(),
  freshRecordMs = DEFAULT_FRESH_RECORD_MS,
} = {}) {
  let info;
  try {
    info = fs.lstatSync(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'free', reason: 'no-lock-file' };
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      return { state: 'unknown', reason: 'lock-unreadable', path: lockPath };
    }
    throw error;
  }
  if (!info.isFile()) return { state: 'unknown', reason: 'lock-not-a-regular-file', path: lockPath };
  let record = null;
  try {
    record = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      return { state: 'unknown', reason: 'lock-unreadable', path: lockPath };
    }
  }
  const ageMs = Math.max(0, now - info.mtimeMs);
  if (!record || typeof record !== 'object') {
    // The file appears before its content when a filesystem has no hard links,
    // so a young empty file belongs to a writer that is one syscall away from
    // done. Stealing it would let both instances run.
    return ageMs < freshRecordMs
      ? { state: 'unknown', reason: 'record-being-written', ageMs }
      : { state: 'stale', reason: 'record-unreadable', ageMs };
  }
  const base = { record, ageMs };
  const pid = Number(record.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: 'stale', reason: 'record-has-no-pid', ...base };
  const boot = bootIdentity(procRoot);
  // Another hostname is a record from before a rename, or from another machine
  // sharing the directory, which SQLite does not support anyway. Refusing on it
  // would refuse forever, so it is stale, as it always was. The same boot id
  // means this machine was renamed while the writer ran: judge the pid.
  if (record.hostname && record.hostname !== hostname && !(boot && record.bootId === boot)) {
    return { state: 'stale', reason: 'written-on-another-host', ...base };
  }
  if (boot && record.bootId && record.bootId !== boot) {
    return { state: 'stale', reason: 'lock-from-an-earlier-boot', ...base };
  }
  if (!fs.existsSync(procRoot)) {
    const foreign = readForeignSignature(pid);
    if (foreign.state === 'gone') return { state: 'stale', reason: 'pid-gone', ...base, pid };
    if (foreign.state === 'present') {
      const same = record.entry ? runsEntry(foreign, record.entry) : knownProgram(foreign.cmdline);
      if (same === false) return { state: 'stale', reason: 'pid-runs-another-program', ...base, pid };
      if (record.startMs && foreign.startMs && Math.abs(record.startMs - foreign.startMs) > 3_000) {
        return { state: 'stale', reason: 'pid-recycled', ...base, pid };
      }
      if (same === true || (record.startMs && foreign.startMs)) {
        return { state: 'live', reason: 'same-process-same-boot', ...base, pid };
      }
    }
    return signalOnly(pid, base, record);
  }
  const signature = readProcSignature(pid, procRoot);
  if (signature.state === 'gone') return { state: 'stale', reason: 'pid-gone', ...base };
  if (signature.state === 'thread') return { state: 'stale', reason: 'pid-is-a-thread', ...base, pid, tgid: signature.tgid };
  if (signature.state === 'denied' || !sameUser(record.uid, signature.uid)) {
    return { state: 'stale', reason: 'pid-belongs-to-another-user', ...base, uid: signature.uid };
  }
  if (signature.state === 'present') {
    // The exact entry the record names, or for a record from an earlier
    // release, whether the pid runs any of our programs.
    const sameEntry = record.entry ? runsEntry(signature, record.entry) : knownProgram(signature.cmdline);
    if (record.startTicks && signature.startTicks && record.startTicks !== signature.startTicks) {
      return { state: 'stale', reason: 'pid-recycled', ...base, pid };
    }
    if (sameEntry === false) return { state: 'stale', reason: 'pid-runs-another-program', ...base, pid };
    if (record.startTicks && signature.startTicks === record.startTicks) {
      return { state: 'live', reason: 'same-process-same-boot', ...base, pid };
    }
    if (sameEntry === true) return { state: 'live', reason: 'same-program-this-boot', ...base, pid };
    return { state: 'unknown', reason: 'no-process-identity', ...base, pid };
  }
  return signalOnly(pid, base, record);
}

// The last few reclaims stay next to the lock, so the reason an instance had to
// break one is still readable after the fact (`ovsa status`, a support log).
function remember(lockPath, decision, { now = Date.now() } = {}) {
  const line = JSON.stringify({
    at: new Date(now).toISOString(),
    reason: decision.reason,
    record: decision.record
      ? { pid: decision.record.pid, startedAt: decision.record.startedAt, entry: decision.record.entry }
      : null,
    ageMs: decision.ageMs,
  });
  try {
    const file = `${lockPath}.reclaimed`;
    const kept = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-4) : [];
    fs.writeFileSync(file, `${[...kept, line].filter(Boolean).join('\n')}\n`, { mode: 0o600 });
  } catch {}
}

// One reclaim at a time, so two starters cannot both unlink and both create.
// mkdir is the atomic primitive; a reclaim that died leaves its directory,
// which is dropped once it is old enough to be nobody's.
function withReclaimMutex(lockPath, { mutexStaleMs = DEFAULT_MUTEX_STALE_MS, now = Date.now } = {}, body) {
  const mutex = `${lockPath}.reclaim`;
  try {
    fs.mkdirSync(mutex, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let age = 0;
    try { age = now() - fs.lstatSync(mutex).mtimeMs; } catch { return 'busy'; }
    if (age < mutexStaleMs) return 'busy';
    try { fs.rmdirSync(mutex); } catch {}
    return 'busy';
  }
  try {
    return body();
  } finally {
    try { fs.rmdirSync(mutex); } catch {}
  }
}

// A lock is released when its holder exits, whatever path it exits by. The old
// release ran only at the end of a graceful shutdown, so a start that failed
// after taking the lock left the file behind for the next one to trip over.
const heldLocks = new Set();
let exitHookInstalled = false;
const releaseHeldLocks = () => {
  for (const lock of heldLocks) {
    try { lock.release(); } catch {}
  }
  heldLocks.clear();
};

export class InstanceLock {
  constructor(lockPath, options = {}) {
    this.lockPath = lockPath;
    this.options = options;
    this.held = false;
    this.record = null;
    this.lastDecision = null;
  }

  buildRecord() {
    const signature = readProcSignature(process.pid, this.options.procRoot ?? '/proc');
    const now = this.options.now ? this.options.now() : Date.now();
    return {
      version: RECORD_VERSION,
      pid: process.pid,
      uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
      startTicks: signature.state === 'present' ? signature.startTicks : undefined,
      bootId: bootIdentity(this.options.procRoot ?? '/proc') ?? undefined,
      entry: entryPoint() ?? undefined,
      hostname: os.hostname(),
      startedAt: new Date(now).toISOString(),
      // For the platforms without /proc, where the OS reports a start time.
      startMs: now,
    };
  }

  // The record has to appear complete or not at all: hard-link a fully written
  // temporary file into place, which fails with EEXIST exactly like O_EXCL.
  writeExclusive(record) {
    const temporary = `${this.lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    let staged = null;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      staged = temporary;
    } catch {
      return this.writeExclusiveByOpen(record);
    }
    try {
      fs.linkSync(staged, this.lockPath);
    } catch (error) {
      if (error.code === 'EEXIST') throw error;
      // A filesystem without hard links (exFAT on a Pi's disk, some network
      // mounts): fall back to O_EXCL, and let readers wait out the window in
      // which the file is still empty.
      return this.writeExclusiveByOpen(record);
    } finally {
      fs.rmSync(staged, { force: true });
    }
  }

  writeExclusiveByOpen(record) {
    const fd = fs.openSync(this.lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  inspect() {
    const decision = inspect(this.lockPath, this.options);
    this.lastDecision = decision;
    return decision;
  }

  // Returns the decision that led to taking the lock: `null` for a free lock,
  // otherwise the stale record that was reclaimed, so the caller can log why.
  acquire() {
    const { deadlineMs = DEFAULT_DEADLINE_MS, now = Date.now, waitForHolderMs = 0 } = this.options;
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true, mode: 0o700 });
    const deadline = now() + deadlineMs;
    // A rolling restart hands the lock over within seconds: the old process is
    // on its way out. Waiting for it beats exiting, which a supervisor counts
    // as a failed start.
    const holderDeadline = now() + waitForHolderMs;
    let decision = null;
    for (;;) {
      const record = this.buildRecord();
      try {
        this.writeExclusive(record);
        this.record = record;
        this.held = true;
        heldLocks.add(this);
        if (!exitHookInstalled) {
          exitHookInstalled = true;
          process.once('exit', releaseHeldLocks);
        }
        return decision;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      decision = this.inspect();
      if (decision.state === 'live') {
        if (now() < holderDeadline) {
          sleepSync(Math.min(100, Math.max(1, holderDeadline - now())));
          continue;
        }
        const who = decision.record ?? {};
        throw Object.assign(new Error(
          `another ov-superagent instance is running (pid ${who.pid}`
          + `${who.startedAt ? `, started ${who.startedAt}` : ''}, holding ${this.lockPath}: ${decision.reason})`,
        ), { code: 'lock_held', decision });
      }
      if (decision.state === 'stale') {
        const outcome = withReclaimMutex(this.lockPath, this.options, () => {
          const confirmed = this.inspect();
          if (confirmed.state !== 'stale') return confirmed.state === 'free' ? 'free' : 'busy';
          try {
            fs.unlinkSync(this.lockPath);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          remember(this.lockPath, confirmed, { now: now() });
          this.reclaimed = confirmed;
          return 'reclaimed';
        });
        if (outcome === 'busy' || outcome === 'free') {
          if (now() >= deadline) break;
          sleepSync(Math.min(50, Math.max(1, deadline - now())));
        }
        continue;
      }
      if (decision.reason !== 'record-being-written') {
        throw Object.assign(new Error(
          `cannot decide whether the daemon lock at ${this.lockPath} is stale (${decision.reason}`
          + `${decision.record?.pid ? `, pid ${decision.record.pid}` : ''}); `
          + 'remove it with: ovsa lock --break',
        ), { code: 'lock_unavailable', decision });
      }
      if (now() >= deadline) break;
      sleepSync(Math.min(100, Math.max(1, deadline - now())));
    }
    throw Object.assign(new Error(
      `failed to acquire daemon lock (${decision?.state ?? 'unknown'}: ${decision?.reason ?? 'no answer'}`
      + `${decision?.record?.pid ? `, pid ${decision.record.pid}` : ''}): ${this.lockPath}`,
    ), { code: 'lock_unavailable', decision });
  }

  // Only our own record goes away. An instance that replaced it keeps its lock.
  release() {
    if (!this.held) return;
    this.held = false;
    heldLocks.delete(this);
    try {
      const owner = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
      const mine = Number(owner.pid) === process.pid
        && owner.startedAt === this.record?.startedAt
        && owner.bootId === this.record?.bootId;
      if (mine) fs.unlinkSync(this.lockPath);
    } catch {}
  }

  // `ovsa lock --break`: take the file away whatever it says, and report what it
  // said, so the reason reaches whoever ran the command.
  static breakStale(lockPath, options = {}) {
    const decision = inspect(lockPath, options);
    if (decision.state === 'free') return decision;
    try { fs.unlinkSync(lockPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    remember(lockPath, decision, options);
    return decision;
  }
}
