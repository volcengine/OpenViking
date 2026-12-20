// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A worker turn proves its process is alive by a durable heartbeat. A worker
// whose process disappears with the daemon, or whose host dies, leaves a
// `running` task behind with no live owner. After this budget the TaskManager
// settles the task after its lease expires. 0 disables periodic expiry.
export const WORKER_HEARTBEAT_TIMEOUT_MS = 120_000;
export const WORKER_STARTUP_GRACE_MS = 15 * 60_000;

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
