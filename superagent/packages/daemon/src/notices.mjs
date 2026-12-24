// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { formatInboundLine, resolveReplyTarget, eventDeliveryItem } from './runtime-input.mjs';
import { safeChatLookupError, safeError } from './logger.mjs';
import { classifyModelError, resolveRuntimeModelTarget } from './runtime-catalog.mjs';

// After one automatic fallback, no further automatic switch is
// attempted within this window (prevents switch churn if the user moves back).
export const MODEL_FALLBACK_COOLDOWN_MS = 5 * 60 * 1_000;

// The daemon's own OVSA event-stream loss errors (`dshEventsLostError` in
// dsh-event-stream.mjs) embed raw sequence numbers: `dsh event stream gap: seq
// <ranges>` / `dsh event stream out of order: seq S (expected E)`. Failure
// classifiers below read bare numeric tokens (402 quota, 429/5xx transient,
// 3003/3083 gateway) out of error text, so a gap's seq 402/429/500/599/3003/
// 3083 must not be mistaken for a provider or HTTP failure. Keep this the one
// definition of the prefix; worker-settings and worker-executor import it.
const EVENT_STREAM_LOSS = /^dsh event stream (?:gap: seq |out of order: seq )/;

/** Whether `message` (a string or Error) is the daemon's event-stream loss text. */
export function isEventStreamLossText(message) {
  const text = typeof message === 'string' ? message : String(message?.message ?? message ?? '');
  return EVENT_STREAM_LOSS.test(text);
}

export function classifyRuntimeFailure(error, modelError) {
  const message = String(error?.message ?? error ?? '');
  // A stream gap is lost turn data, not a provider or transport fault: never
  // blocked and never recoverable, however its embedded seq looks.
  if (isEventStreamLossText(message)) return { blocked: false, recoverable: false };
  if (/\b(?:cancelled|canceled|abort|permission denied|unauthorized|forbidden|invalid api key|tool (?:error|failed)|business error)\b/i.test(message)) {
    return { blocked: true, recoverable: false };
  }
  const classified = modelError || classifyModelError(error);
  if (['no-permission', 'effort'].includes(classified.kind)
    || [400, 401, 403, 404, 422].includes(classified.status)) {
    return { blocked: true, recoverable: false };
  }
  const recoverable = classified.retryable
    || /\b(?:timeout|timed out|rate[_ ]limit(?:ed)?|quota exceeded|too many requests|you(?:'|’)ve hit your (?:\d+[- ]hour|weekly) limit|(?:\d+[- ]hour|weekly|usage) limit(?: reached| exceeded)?|overloaded|temporarily unavailable|service unavailable|network|connection (?:lost|reset|refused)|ECONNRESET|ETIMEDOUT|bad gateway|upstream|empty (?:stream|response)|3003|3083)\b|空流/i.test(message);
  return { blocked: false, recoverable };
}

function affectedInput(event) {
  return [
    `source=${event.source ?? event.connectorInstance ?? 'unknown'}`,
    event.chatId && `chat=${event.chatId}`,
    event.threadId && `thread=${event.threadId}`,
    event.messageId && `message_id=${event.messageId}`,
    event.eventId && `event=${event.eventId}`,
  ].filter(Boolean).join(' ');
}

// What happens when a model turn fails: one bounded backup window where a
// backup runtime is configured, then one failure notice per conversation (and
// one owner notice per runtime) until the runtime recovers, so a failure is
// reported once and never repeated. Without a backup the owner chooses where
// to go: the notice says how (switchHint), and offers the Runtime and model
// card where the owner's IM takes one (switchCard).
export class FailurePolicy {
  constructor({
    config,
    store,
    actions,
    logger,
    runtime,
    recordActivity,
    isOwner = () => false,
    mentionTarget = () => null,
    isStopping = () => false,
    switchOptions = () => [],
    switchCard = null,
    clock = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  }) {
    this.config = config;
    this.store = store;
    this.actions = actions;
    this.logger = logger;
    this.runtime = runtime;
    this.recordActivity = recordActivity;
    this.isOwner = isOwner;
    this.mentionTarget = mentionTarget;
    this.isStopping = isStopping;
    // The runtimes this machine can start, and a builder of the card to switch
    // on (null: none), offered by the owner notice about a failure.
    this.switchOptions = switchOptions;
    this.switchCard = switchCard;
    this.clock = clock;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.primaryRuntime = config.primaryRuntime
      || (config.initialModel ? resolveRuntimeModelTarget(config.initialModel).runtime : 'claude');
    this.backupWindow = null;
    this.returnTimer = null;
    // In-memory: chatId (or scope for non-chat events) -> { summary, atMs } of
    // the delivered failure notice. A chat that was told once stays quiet,
    // whatever the error, until any turn succeeds (see onTurnSucceeded); an
    // @-mention of the bot still gets a notice. Not persisted: a restart may
    // report once more.
    this.failureNoticeMutes = new Map();
    // In-memory: runtime -> { summary, atMs } of the owner notice about a
    // recoverable failure there. A usage limit or a broken model fails every
    // input on that runtime, so the owner is told once, not once per input,
    // until a turn succeeds there. A backup's mute also ends when a new outage
    // of the primary starts (tryModelFallback): a backup serves no turns of its
    // own in between. Not persisted, like the mutes above.
    this.runtimeFailureMutes = new Map();
    // In-memory: primary runtime -> atMs of the owner notice that the backup
    // took over. Each timed return that finds the primary still down switches
    // again; the owner is told once, until a turn succeeds on that primary.
    this.fallbackNoticeMutes = new Map();
    // Automatic runtime fallback state (see tryModelFallback).
    this.fallbackInProgress = false;
    this.lastFallbackAtMs = 0;
  }

  // Any successful turn means the runtime has recovered (a usage limit or a
  // broken model is runtime-wide), so every conversation may be told again.
  // The owner's mutes end only for the runtime that served the turn: a backup
  // answering says nothing about the primary it stands in for.
  onTurnSucceeded() {
    this.failureNoticeMutes.clear();
    if (this.runtimeFailureMutes.size === 0 && this.fallbackNoticeMutes.size === 0) return;
    const runtime = this.activeRuntime();
    this.runtimeFailureMutes.delete(runtime);
    this.fallbackNoticeMutes.delete(runtime);
  }

  activeRuntime() {
    return this.store.getCognitionState?.()?.runtime ?? this.runtime?.runtime ?? null;
  }

  // A transport can report a late failure after the turn already made every
  // decision it owed. The decisions ledger is terminal by definition, with
  // one explicit outcome per input. Treat any recorded outcome as terminal so
  // new delivery kinds do not need to be hard-coded here.
  terminalDecisions(inboundSeqs) {
    const seqs = [...new Set((Array.isArray(inboundSeqs) ? inboundSeqs : [])
      .filter((seq) => seq !== null && seq !== undefined))];
    if (seqs.length === 0 || typeof this.store.decisionOutcome !== 'function') return null;
    const decisions = [];
    try {
      for (const seq of seqs) {
        const row = this.store.inboundBySeq(seq);
        if (!row?.scopeKey) return null;
        const outcome = this.store.decisionOutcome(row.seq);
        if (!outcome) return null;
        decisions.push({ seq: row.seq, outcome, row });
      }
    } catch {
      return null;
    }
    return decisions;
  }

  // A failed turn first gets one shot at the configured fallback;
  // when that is not applicable (or the switch itself fails) the normal failure
  // notice goes out instead.
  async onTurnFailed(info) {
    const decisions = this.terminalDecisions(info.inboundSeqs);
    if (decisions) {
      const latest = decisions.reduce((left, right) => left.seq > right.seq ? left : right);
      this.recordActivity('agent.failure_after_decision', {
        summary: safeError(info.error),
        status: 'IGNORED',
        conversationKey: latest.row.conversationKey,
        inboundSeq: latest.seq,
        metadata: {
          inboundSeqs: decisions.map((decision) => decision.seq),
          outcomes: decisions.map((decision) => decision.outcome),
        },
      });
      return false;
    }
    try {
      if (await this.tryModelFallback(info)) return true;
    } catch (error) {
      this.logger.warn('model_fallback_failed', { error: safeError(error) });
    }
    if (classifyRuntimeFailure(info.error, info.modelError).recoverable) {
      await this.notifyRuntimeFailure(info);
      return false;
    }
    await this.notifyTurnFailure(info);
    return false;
  }

  stop() {
    if (this.returnTimer !== null) this.clearTimer(this.returnTimer);
    this.returnTimer = null;
    this.backupWindow?.release?.();
    this.backupWindow = null;
  }

  // Explicit selections, including the currently active backup, take ownership
  // from the timer. Automatic switches do not change the preferred primary.
  // An operator's choice starts the owner notices over as well.
  onRuntimeSelected(runtime) {
    this.stop();
    this.primaryRuntime = runtime;
    this.runtimeFailureMutes.clear();
    this.fallbackNoticeMutes.clear();
  }

  async returnToPrimary(window) {
    if (window.returning) return;
    this.returnTimer = null;
    if (this.isStopping() || this.backupWindow !== window) return;
    const snapshot = this.runtime.snapshot?.();
    if (this.store.getCognitionState().runtime !== window.backupRuntime
      || (snapshot && snapshot.revision !== window.revision)) {
      this.stop();
      return;
    }
    // Close ingress now, not after whenIdle resolves. The transports can finish
    // queued work; later events remain in the Harness/Inbox's durable queue.
    window.release = this.runtime.holdAdmission?.();
    window.returning = true;
    try {
      const result = await this.runtime.transition({
        kind: 'select-runtime', runtime: window.primaryRuntime, model: window.primaryModel,
        expectedRuntime: window.backupRuntime, expectedRevision: window.revision,
        persistPreference: false, whenIdle: true,
      });
      if (result.ok === false) {
        if (['stale-snapshot', 'runtime-changed'].includes(result.reason)) { this.stop(); return; }
        throw new Error(result.reason || 'runtime return failed');
      }
      this.recordActivity('agent.fallback', {
        status: 'RESTORED', summary: `已恢复主 runtime ${window.primaryRuntime}`,
        metadata: { runtime: window.primaryRuntime },
      });
      this.stop();
    } catch (error) {
      if (this.isStopping() || this.backupWindow !== window) return;
      // Do not spend more backup quota after the deadline when primary cannot
      // start. An operator runtime selection or restart can release the queue.
      window.returning = false;
      this.logger.warn('model_fallback_return_failed', { error: safeError(error) });
      this.recordActivity('agent.fallback', { status: 'FAILED', summary: safeError(error),
        metadata: { runtime: window.primaryRuntime, phase: 'return', admission: 'held' } });
      try { await this.actions.notifyOwnerForEvent(window.last,
        `主 runtime 恢复失败，新请求已暂停：${safeError(error)}`.slice(0, 600), 'fallback-return-failed'); } catch {}
    }
  }

  // Retry the failed turn once on the backup, retaining the primary preference.
  // Backup failures cannot recurse, and a cooldown bounds repeated windows.
  // Only a configured backup (fallbackRuntime) is tried: there is none by
  // default, as switching spends another runtime's quota.
  async tryModelFallback({ inboundSeqs, error, modelError }) {
    const primaryRuntime = this.primaryRuntime;
    const backupRuntime = this.config.fallbackRuntime;
    if (!backupRuntime || this.isStopping() || primaryRuntime === backupRuntime
      || this.store.getCognitionState().runtime !== primaryRuntime) return false;
    // Transports also report sanitized strings. Only recognizable model/network
    // outages may activate a configurable route; tools, cancellation and denied
    // credentials must not be retried through a different runtime.
    const failure = classifyRuntimeFailure(error, modelError);
    if (failure.blocked) return false;
    // The legacy Claude fallback retries any non-blocked failure, so the
    // classifier's recoverable:false alone would still switch on a gap. Data
    // loss must never be replayed on another runtime.
    if (isEventStreamLossText(error)) return false;
    const legacyClaude = !this.config.primaryRuntime && !this.config.initialModel && primaryRuntime === 'claude';
    if (!legacyClaude && !failure.recoverable) return false;
    if (this.fallbackInProgress) return false;
    const now = this.clock();
    if (now - this.lastFallbackAtMs < MODEL_FALLBACK_COOLDOWN_MS) return false;
    const seqs = (Array.isArray(inboundSeqs) ? inboundSeqs : []).filter((seq) => seq != null);
    const rows = [];
    for (const seq of seqs) {
      let row = null;
      try { row = this.store.inboundBySeq(seq); } catch { /* ignore */ }
      if (row?.eventId) rows.push(row);
    }
    if (rows.length === 0) return false; // nothing to retry on the fallback model
    // FALLBACK_MODEL is a preference. Without it the backup starts on its saved
    // or own default model; with it, a model the backup's live catalogue no
    // longer lists gives way to the backup's default or another model the
    // catalogue lists (allowModelFallback).
    const model = this.config.fallbackModel || undefined;
    const primaryModel = this.runtime.model;
    this.stop();
    const errorSummary = safeError(error);
    this.fallbackInProgress = true;
    this.lastFallbackAtMs = now;
    let applied = model;
    let modelFallback = null;
    try {
      const result = await this.runtime.transition({
        kind: 'select-runtime', runtime: backupRuntime, model, expectedRuntime: primaryRuntime,
        persistPreference: false, allowModelFallback: true,
      });
      if (result.ok === false) throw new Error(result.reason || 'runtime switch failed');
      // What the switch committed: '' is the backup's own default, never a
      // model its catalogue turned down (modelFallback.from).
      applied = result.model ?? model;
      modelFallback = result.modelFallback ?? null;
    } catch (switchError) {
      this.recordActivity('agent.fallback', {
        summary: safeError(switchError),
        status: 'FAILED',
        conversationKey: rows.at(-1)?.conversationKey,
        inboundSeq: seqs.at(-1),
        metadata: { model, error: errorSummary },
      });
      this.logger.warn('model_fallback_switch_failed', { error: safeError(switchError) });
      return false; // fall through to the normal failure notice
    } finally {
      this.fallbackInProgress = false;
    }
    const noticeMuted = this.fallbackNoticeMutes.has(primaryRuntime);
    // A new outage of the primary: the backup failing along with it is news
    // again, however long ago its mute was set.
    if (!noticeMuted) this.runtimeFailureMutes.delete(backupRuntime);
    // Name a model the catalogue turned down (a stale FALLBACK_MODEL, or one the
    // backup saved), so the setting gets fixed.
    const unavailable = modelFallback?.from ? `（${modelFallback.from} 不可用）` : '';
    this.recordActivity('agent.fallback', {
      summary: `${primaryRuntime} 失败，已自动切换到 ${applied || backupRuntime} 重试${unavailable}`,
      status: 'SWITCHED',
      conversationKey: rows.at(-1)?.conversationKey,
      inboundSeq: seqs.at(-1),
      metadata: { model: applied, error: errorSummary, inboundSeqs: seqs,
        ...(modelFallback ? { modelFallback } : {}), ...(noticeMuted ? { noticeMuted } : {}) },
    });
    const last = rows.at(-1);
    const returnAfterMs = this.config.fallbackReturnAfterMs ?? 600_000;
    const window = { primaryRuntime, primaryModel, backupRuntime, last,
      revision: this.runtime.snapshot?.().revision, returning: false,
      deadline: this.clock() + returnAfterMs };
    this.backupWindow = window;
    const notice = (`${primaryRuntime} 运行异常，已自动切换到 ${applied || backupRuntime} 重试${unavailable}。`
      + `${primaryRuntime} 恢复前，再次切换不另行通知。\n`
      + `异常：${errorSummary}\n受影响消息：${affectedInput(last)}`).slice(0, 1200);
    // Preserve input identities and the shared action ledger across runtimes.
    // This is a turn retry, not a promise of exactly-once arbitrary shell tools.
    const admitted = this.runtime.submit(rows.map((row) => eventDeliveryItem(row, row.seq, {
      text: formatInboundLine(row, null, {
        owner: this.isOwner(row), mention: this.mentionTarget(row), replyTo: resolveReplyTarget(this.store, row),
      }),
      seq: row.seq,
    })));
    if (returnAfterMs > 0) {
      this.returnTimer = this.setTimer(() => { void this.returnToPrimary(window); }, Math.max(1, window.deadline - this.clock()));
      this.returnTimer?.unref?.();
    }
    if (admitted?.accepted === false) throw new Error(`fallback retry rejected: ${admitted.reason}`);
    // Delivery cannot delay retry admission or the start of the return clock.
    if (!noticeMuted) {
      try {
        const sent = await this.actions.notifyOwnerForEvent(last, notice, 'fallback-notice');
        if (sent?.ok) this.fallbackNoticeMutes.set(primaryRuntime, this.clock());
      } catch (noticeError) {
        this.logger.warn('model_fallback_notice_failed', { error: safeError(noticeError) });
      }
    }
    return true;
  }

  async notifyRuntimeFailure({ inboundSeqs, error }) {
    if (this.isStopping()) return;
    const seqs = Array.isArray(inboundSeqs) ? inboundSeqs : [];
    const seq = seqs.at(-1) ?? null;
    const inbound = seq === null || seq === undefined ? null : this.store.inboundBySeq(seq);
    const errorSummary = safeError(error);
    const runtime = this.activeRuntime();
    if (this.runtimeFailureMutes.has(runtime)) {
      this.recordActivity('agent.failure_notice', {
        summary: errorSummary,
        status: 'MUTED',
        conversationKey: inbound?.conversationKey,
        inboundSeq: seq ?? undefined,
        metadata: { notify: 'owner', runtime, reason: 'owner_already_notified_until_recovery' },
      });
      return;
    }
    this.recordActivity('agent.failure_notice', {
      summary: errorSummary,
      status: inbound ? 'NOTIFYING_OWNER' : 'NO_TARGET',
      conversationKey: inbound?.conversationKey,
      inboundSeq: seq ?? undefined,
      metadata: { notify: 'owner' },
    });
    if (!inbound) return;
    const notice = (`Runtime 处理失败，未向原用户暴露异常。${runtime ? `${runtime} ` : ''}恢复前，后续失败不再逐条通知。\n`
      + `异常：${errorSummary}\n受影响消息：${affectedInput(inbound)}`).slice(0, 1200) + this.switchHint(runtime);
    const sent = await this.actions.notifyOwnerForEvent(inbound, notice, 'runtime-failure-notice',
      this.switchCard ? { card: this.switchCard } : undefined);
    if (sent.ok) {
      // Only a delivered notice arms the mute; a failed send stays eligible to retry.
      this.runtimeFailureMutes.set(runtime, { summary: errorSummary, atMs: this.clock() });
    } else {
      this.recordActivity('agent.failure_notice', {
        summary: safeChatLookupError(sent.error),
        status: 'FAILED',
        conversationKey: inbound.conversationKey,
        inboundSeq: seq ?? undefined,
        metadata: { notify: 'owner' },
      });
    }
  }

  // How the owner moves the agent off a failing runtime: by a command, which
  // the Core answers itself where the model on that runtime cannot answer
  // anything. Names the other runtimes this machine can start, leaving out
  // those known to be down (told about, or the primary a backup stands in for).
  switchHint(runtime) {
    const down = new Set([runtime, ...this.runtimeFailureMutes.keys(), this.backupWindow?.primaryRuntime]);
    let others = [];
    try { others = (this.switchOptions() ?? []).filter((id) => !down.has(id)); } catch { /* named none */ }
    return others.length
      ? `\n要换用其他 Runtime，发 /runtime <名称>（可选：${others.join('、')}）；只换模型发 /model <名称>。`
      : '\n要换模型，发 /model <名称>。';
  }

  // A failed turn consumes its messages without replying; tell the sender
  // programmatically. Best effort: reply to the last inbound message of the
  // failed turn. A conversation gets this notice once; later failures there are
  // recorded as activity only until the runtime recovers.
  async notifyTurnFailure({ inboundSeqs, error }) {
    if (this.isStopping()) return;
    const seqs = Array.isArray(inboundSeqs) ? inboundSeqs : [];
    const seq = seqs.at(-1) ?? null;
    const inbound = seq === null || seq === undefined ? null : this.store.inboundBySeq(seq);
    const errorSummary = safeError(error);
    // Mention bypass: an inbound of the failed turn that @-mentions the bot
    // always gets the notice. When the Connector does not know the bot's id,
    // any @-mention counts.
    const mentioned = seqs.some((itemSeq) => {
      const row = itemSeq === seq ? inbound : this.store.inboundBySeq(itemSeq);
      const target = row ? this.mentionTarget(row) : null;
      return target ? target !== 'other' : Array.isArray(row?.mentions) && row.mentions.length > 0;
    });
    // Keyed by chat, not by thread: one notice per group (or direct chat).
    const scopeKey = inbound?.chatId ?? inbound?.scopeKey ?? inbound?.conversationKey;
    if (scopeKey && !mentioned && this.failureNoticeMutes.has(scopeKey)) {
      this.recordActivity('agent.failure_notice', {
        summary: errorSummary,
        status: 'MUTED',
        conversationKey: inbound.conversationKey,
        inboundSeq: seq ?? undefined,
        metadata: { reason: 'already_notified_until_recovery' },
      });
      return;
    }
    const chatMessage = inbound?.chatId && inbound?.messageId && inbound.kind?.startsWith('message.');
    const notice = `⚠️ 这一轮处理异常：${error}`.slice(0, 600)
      + (chatMessage ? '\n（消息不会自动重试；可再发一次，或用 /effort、/model 调整后重试）'
        : '\n（事件不会自动重试，请检查运行状态后决定是否重试。）');
    this.recordActivity('agent.failure_notice', {
      summary: errorSummary,
      status: inbound?.replyRoute ? 'NOTIFYING' : 'NO_TARGET',
      conversationKey: inbound?.conversationKey,
      inboundSeq: seq ?? undefined,
    });
    if (!inbound?.replyRoute) return;
    const sent = await this.actions.replyToEvent(inbound, notice, 'failure-notice');
    if (!sent.ok) {
      this.recordActivity('agent.failure_notice', {
        summary: safeChatLookupError(sent.error),
        status: 'FAILED',
        conversationKey: inbound.conversationKey,
        inboundSeq: seq ?? undefined,
      });
      return;
    }
    // Only a delivered notice arms the mute; a failed send stays eligible to retry.
    if (scopeKey) {
      this.failureNoticeMutes.set(scopeKey, { summary: errorSummary, atMs: Date.now() });
    }
  }
}
