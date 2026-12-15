// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Lightweight auto-refresh controller for Activity ("Messages and decisions"):
// polls every 10s while visible and unobstructed, refreshes on tab return,
// deduplicates in-flight requests, supports weak ETag / 304, and skips DOM
// updates when the visible snapshot fingerprint is unchanged.

export const CONVERSATION_POLL_MS = 10_000;
const VISIBILITY_MIN_GAP_MS = 800;

export function conversationFingerprint(data) {
  if (!data || typeof data !== 'object') return '';
  const rounds = Array.isArray(data.rounds) ? data.rounds : [];
  const summary = {
    currentEpoch: data.currentEpoch ?? null,
    nextBefore: data.nextBefore ?? null,
    router: data.router
      ? [data.router.runtime ?? null, data.router.model ?? null, data.router.effort ?? null, data.router.epoch ?? null]
      : null,
    context: data.context
      ? [
        data.context.runtime ?? null,
        data.context.remaining ?? null,
        data.context.contextWindow ?? null,
        data.context.inputTokens ?? null,
        data.context.epoch ?? null,
        data.context.at ?? null,
      ]
      : null,
    rounds: rounds.map((round) => ([
      round.id ?? null,
      round.seq ?? null,
      round.eventId ?? null,
      round.decision ?? null,
      round.outcome ?? null,
      round.decidedAt ?? null,
      Boolean(round.started),
      Boolean(round.missing),
      round.tools ?? 0,
      round.durationMs ?? null,
      round.epoch ?? null,
      round.group ?? null,
      round.sender ?? null,
      round.text ?? '',
      Array.isArray(round.steps) ? round.steps.length : 0,
      (round.replies ?? []).map((reply) => ([
        reply.outboxId ?? null,
        reply.state ?? null,
        reply.action ?? null,
        reply.text ?? '',
        reply.reaction ?? null,
        reply.reason ?? null,
        reply.at ?? null,
      ])),
      (round.tasks ?? []).map((task) => ([
        task.id ?? null,
        task.status ?? null,
        task.title ?? '',
        task.runtime ?? null,
        Boolean(task.reopened),
      ])),
    ])),
  };
  return JSON.stringify(summary);
}

export function createConversationAutoRefresh({
  intervalMs = CONVERSATION_POLL_MS,
  visibilityCooldownMs = VISIBILITY_MIN_GAP_MS,
  canPoll,
  fetchSnapshot,
  onUpdate,
  onUnauthorized = null,
  initialEtag = null,
  initialData = null,
  documentObj = typeof document !== 'undefined' ? document : null,
  setIntervalFn = globalThis.setInterval,
  clearIntervalFn = globalThis.clearInterval,
  nowFn = Date.now,
} = {}) {
  let etag = initialEtag ?? null;
  let fingerprint = initialData ? conversationFingerprint(initialData) : '';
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
      const result = await fetchSnapshot({ ifNoneMatch: etag });
      if (stopped) return { status: 'stopped' };
      lastCompletedAt = nowFn();
      if (!result || result.unchanged) {
        if (result?.etag) etag = result.etag;
        return { status: 'unchanged' };
      }
      const nextData = result.data;
      if (!nextData) return { status: 'unchanged' };
      const nextFp = conversationFingerprint(nextData);
      if (nextFp === fingerprint) {
        etag = result.etag ?? etag;
        return { status: 'unchanged' };
      }
      // Re-check guards after await so opening a drawer or paginating mid-flight
      // is never interrupted, and keep the previous baseline so the next allowed
      // poll will apply the missed change.
      if (!canPoll?.()) return { status: 'deferred' };
      etag = result.etag ?? null;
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

  function syncBaseline({ etag: nextEtag = undefined, data = null } = {}) {
    if (nextEtag !== undefined) etag = nextEtag;
    if (data) fingerprint = conversationFingerprint(data);
    lastCompletedAt = nowFn();
  }

  return {
    start,
    stop,
    poll,
    syncBaseline,
    get etag() { return etag; },
    get fingerprint() { return fingerprint; },
    get inFlight() { return inFlight; },
    get stopped() { return stopped; },
  };
}
