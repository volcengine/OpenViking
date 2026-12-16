// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Lightweight 60s silent auto-refresh controller for Background Tasks ("后台任务"):
// polls every 60s while visible and unobstructed, refreshes on tab return,
// deduplicates in-flight requests, and skips DOM redraws when the snapshot
// fingerprint is unchanged (while tracking per-task relative elapsed buckets
// so live task durations stay accurate across refreshes and tab returns).

export const TASKS_POLL_MS = 60_000;
const VISIBILITY_MIN_GAP_MS = 800;

function isLiveStatus(status) {
  return status === 'running' || status === 'waiting' || status === 'queued';
}

function liveElapsedBucket(task, now) {
  if (!isLiveStatus(task?.status)) return null;
  const start = task?.roundOpenedAt ?? task?.createdAt;
  if (start == null) return null;
  const elapsedMs = Math.max(0, now - start);
  if (elapsedMs < 60_000) return `s:${Math.max(1, Math.round(elapsedMs / 1000))}`;
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return `m:${minutes}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `h:${hours}:${minutes % 60}`;
  return `d:${Math.floor(hours / 24)}`;
}

export function tasksFingerprint(data, { now = Date.now() } = {}) {
  if (!data || typeof data !== 'object') return '';
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const summary = {
    enabled: Boolean(data.enabled),
    writable: Boolean(data.writable),
    slots: data.slots
      ? [
        data.slots.used ?? null,
        data.slots.of ?? null,
        data.slots.reserved ?? null,
        data.slots.reservedOf ?? null,
      ]
      : null,
    tasks: tasks.map((task) => ([
      task?.id ?? null,
      task?.status ?? null,
      task?.title ?? '',
      task?.runtime ?? null,
      task?.model ?? null,
      task?.requester ?? null,
      task?.question ?? null,
      task?.summary ?? null,
      task?.createdAt ?? null,
      task?.updatedAt ?? null,
      task?.endedAt ?? null,
      task?.roundOpenedAt ?? null,
      liveElapsedBucket(task, now),
    ])),
  };
  return JSON.stringify(summary);
}

export function createTasksAutoRefresh({
  intervalMs = TASKS_POLL_MS,
  visibilityCooldownMs = VISIBILITY_MIN_GAP_MS,
  canPoll,
  fetchSnapshot,
  onUpdate,
  onUnauthorized = null,
  initialData = null,
  documentObj = typeof document !== 'undefined' ? document : null,
  setIntervalFn = globalThis.setInterval,
  clearIntervalFn = globalThis.clearInterval,
  nowFn = Date.now,
} = {}) {
  let fingerprint = initialData ? tasksFingerprint(initialData, { now: nowFn() }) : '';
  let inFlight = false;
  let stopped = false;
  let timer = null;
  let lastCompletedAt = nowFn();

  async function poll({ reason = 'interval' } = {}) {
    if (stopped || inFlight) return { status: 'skipped' };
    if (!canPoll?.()) return { status: 'paused' };
    if (reason === 'visibility' && nowFn() - lastCompletedAt < visibilityCooldownMs) {
      return { status: 'cooldown' };
    }
    inFlight = true;
    try {
      const nextData = await fetchSnapshot();
      if (stopped) return { status: 'stopped' };
      const completedAt = nowFn();
      lastCompletedAt = completedAt;
      if (!nextData || typeof nextData !== 'object') return { status: 'unchanged' };
      const nextFp = tasksFingerprint(nextData, { now: completedAt });
      if (nextFp === fingerprint) return { status: 'unchanged' };
      // Re-check guards after await so opening a drawer mid-flight is never interrupted.
      if (!canPoll?.()) return { status: 'deferred' };
      fingerprint = nextFp;
      onUpdate?.(nextData);
      return { status: 'updated' };
    } catch (error) {
      if (!stopped && error?.status === 401) {
        onUnauthorized?.(error);
      }
      return { status: 'error', error };
    } finally {
      inFlight = false;
    }
  }

  function onVisibilityChange() {
    if (stopped) return;
    if (!documentObj?.hidden) void poll({ reason: 'visibility' });
  }

  function start() {
    if (stopped || timer != null) return;
    timer = setIntervalFn(() => { void poll({ reason: 'interval' }); }, intervalMs);
    documentObj?.addEventListener?.('visibilitychange', onVisibilityChange);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer != null) {
      clearIntervalFn(timer);
      timer = null;
    }
    documentObj?.removeEventListener?.('visibilitychange', onVisibilityChange);
  }

  return {
    start,
    stop,
    poll,
    get fingerprint() { return fingerprint; },
    get inFlight() { return inFlight; },
    get stopped() { return stopped; },
  };
}
