// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';

// A worker turn proves its process is alive by a durable heartbeat. A worker
// whose process disappears with the daemon, or whose host dies, leaves a
// `running` task behind with no live owner. After this budget the TaskManager
// stops any surviving process that still matches the recorded identity and
// converges the task to a truthful failed result. 0 turns the mechanism off.
export const WORKER_HEARTBEAT_TIMEOUT_MS = 10 * 60_000;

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
  if (!Number.isInteger(pid) || pid <= 0 || process.platform !== 'linux') return null;
  try {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name is parenthesised and may contain spaces or parentheses.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = fields[19];
    if (!boot || !start) return null;
    return `${boot}:${start}`;
  } catch {
    return null;
  }
}

// True only when the pid currently belongs to the recorded process. A pid with
// no recorded identity is never signalled, since it may have been reused.
export function processMatches(pid, identity) {
  if (!identity) return false;
  return processIdentity(pid) === identity;
}
