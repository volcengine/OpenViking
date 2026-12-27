// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { hostPlatformId } from './platform/index.mjs';

// A worker turn proves its process is alive by a durable heartbeat. A worker
// whose process disappears with the daemon, or whose host dies, leaves a
// `running` task behind with no live owner. After this budget the TaskManager
// stops any surviving process that still matches the recorded identity and
// converges the task to a truthful failed result. 0 turns off periodic lease
// expiry only; cleanup retries for already pending orphans still run.
export const WORKER_HEARTBEAT_TIMEOUT_MS = 120_000;
export const WORKER_STARTUP_GRACE_MS = 15 * 60_000;
export const WORKER_GROUP_STOP_MS = 10_000;

const hasLinuxProcessIdentity = hostPlatformId.startsWith('linux-');

export function workerHeartbeatTimeoutMs(config = {}) {
  const value = config.workerHeartbeatTimeoutMs;
  return Number.isFinite(value) ? Math.max(0, value) : WORKER_HEARTBEAT_TIMEOUT_MS;
}

// Local workers renew often enough that one slow tick does not look stale.
export function workerHeartbeatEveryMs(config = {}) {
  const timeout = workerHeartbeatTimeoutMs(config);
  if (!timeout) return 0;
  return Math.max(1_000, Math.min(30_000, Math.floor(timeout / 4)));
}

// A stale-worker sweep runs at half the lease, bounded to one minute, so a
// lost worker is converged within one and a half lease periods.
export function workerHeartbeatSweepMs(config = {}) {
  const timeout = workerHeartbeatTimeoutMs(config);
  if (!timeout) return 0;
  return Math.max(1_000, Math.min(60_000, Math.floor(timeout / 2)));
}

// Identity of a process beyond its pid, so a recycled pid is never signalled.
// Linux exposes both boot id and process start time in /proc. Other systems
// return null: their stale tasks still converge, but no process is signalled
// from an identity that cannot be verified.
export function processIdentity(pid = process.pid) {
  if (!hasLinuxProcessIdentity || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const start = processStat(pid)?.start;
    if (!boot || !start) return null;
    return `${boot}:${start}`;
  } catch {
    return null;
  }
}

function processStat(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid, state: fields[0], group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return null;
    throw error;
  }
}

// True only when the pid currently belongs to the recorded process. A pid with
// no recorded identity is never signalled, since it may have been reused.
export function processMatches(pid, identity) {
  if (!identity) return false;
  return processIdentity(pid) === identity;
}

function groupMembers(pid) {
  const members = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const member = processStat(Number(name));
    if (member?.group === pid && member.session === pid) members.set(member.pid, member);
  }
  return members;
}

function groupExists(pid) {
  try { process.kill(-pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

// The detached worker owns both its process group and session. A surviving
// member anchors that group's identity if TERM makes the leader exit first.
// Zombies have already stopped executing and cannot be reaped by this daemon.
export async function stopWorkerGroup(pid, identity, { abort } = {}) {
  abort?.throwIfAborted();
  if (!hasLinuxProcessIdentity || !Number.isInteger(pid) || pid <= 0 || !identity) return false;
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!identity.startsWith(`${boot}:`)) return false;
  const leader = processStat(pid);
  if (leader && `${boot}:${leader.start}` !== identity) return false;
  if (leader && (leader.group !== pid || leader.session !== pid)) {
    throw new Error(`Worker ${pid} is not a detached process group leader`);
  }
  if (!groupExists(pid)) return false;
  // The leader may already have exited while children in its detached session
  // survive. A process-group id cannot be reused while any member of that
  // session is still alive, so the surviving members themselves anchor it.
  let previous = leader ? new Map([[pid, leader]]) : groupMembers(pid);
  if (!previous.size) {
    if (!groupExists(pid)) return false;
    throw new Error(`Cannot inspect worker process group ${pid}`);
  }
  const inspect = () => {
    if (!groupExists(pid)) return false;
    const members = groupMembers(pid);
    if (!members.size && groupExists(pid)) throw new Error(`Cannot inspect worker process group ${pid}`);
    if (![...members.values()].some((member) => !['Z', 'X'].includes(member.state))) return false;
    if (![...members.values()].some((member) => previous.get(member.pid)?.start === member.start)) {
      throw new Error(`Cannot verify surviving worker process group ${pid}`);
    }
    previous = members;
    return true;
  };
  const signal = (name) => {
    abort?.throwIfAborted();
    if (!inspect()) return false;
    try { process.kill(-pid, name); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  if (!signal('SIGTERM')) return false;
  const started = performance.now();
  let forced = false;
  while (inspect()) {
    const elapsed = performance.now() - started;
    if (elapsed >= WORKER_GROUP_STOP_MS) throw new Error(`Worker process group ${pid} did not exit within 10 seconds`);
    if (!forced && elapsed >= 4_000) {
      if (!signal('SIGKILL')) break;
      forced = true;
    }
    await delay(100, undefined, { signal: abort });
  }
  return true;
}
