// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { ReleaseGate } from './release-gate.mjs';
import { keywordMatch, nameMatch } from './listen-config.mjs';
import { opaqueRef } from './logger.mjs';
import { normalizeEvent } from './event.mjs';
import { senderLabel } from './runtime-input.mjs';

// The listen gate: which group lines wake the model. A line that is plainly
// for the agent wakes it at once; a line with another reason to look, or any
// line in a chat set to `all`, waits until the chat is quiet and then goes
// with the others that waited; in a chat set to `smart` the rest wait too and
// a small-model judge decides whether they wake it; the rest stay context
// only. A level decides only whether the model is woken, never whether it
// speaks. The database is the record of what waits (connector_events.listen);
// this module holds only the timing, the keyword cooldown and the judge's
// failure streak, all lost on restart by design.

export const SETTLE_MS = 3_000;
const STICKY_PERSON_MS = 30 * 60_000;
const STICKY_THREAD_MS = 8 * 60 * 60_000;
const COOLDOWN_MS = 10 * 60_000;
// How many lines before a batch the judge is shown.
const JUDGE_CONTEXT = 10;
// How long judge calls fail without a success before the owner is told.
const JUDGE_FAILING_MS = 10 * 60_000;

// Group chat messages only. Commands, approval replies, filtered lines and
// lines with a handler of their own are decided before this is asked.
export function isGated(event) {
  return Boolean(event.chatId) && event.chatType === 'group' && event.kind.startsWith('message.');
}

// The row a recall or an edit acts on, whose fate it shares.
function actedOn(event) {
  if (event.messageType === 'recall') return event.parentId;
  return event.kind === 'message.edited' ? event.messageId : null;
}

// The verdict for a gated line: `listen` is null (wake now), 'pending' (wake
// when the chat is quiet), 'judge' (ask the judge when the chat is quiet) or
// 'held' (context only), with the reasons that decided it. `cooled` is the
// scope's cooldown after a keyword-only wake, during which a keyword-only line
// counts as a line without that keyword. `inherited` is the
// listen value of the row a recall or edit acts on, undefined when there is
// none; an edit that now addresses the agent wakes it all the same. The sticky
// checks are functions because they read the database and are needed only
// when nothing plainer decides.
export function listenVerdict(event, {
  level, mention = null, replyTo = null, inherited, names = [], keywords = [], ownerMention = false, cooled = false,
  stickyPerson = () => false, stickyThread = () => false,
}) {
  if (event.data?.context_only === true) return { listen: 'held', reasons: ['context_only'] };
  const direct = [
    (mention === 'me' || mention === 'mixed') && 'mention',
    replyTo?.kind === 'me' && 'reply',
    nameMatch(event.content, names, event.mentions) && 'name',
    event.data?.addressed === true && 'addressed',
  ].filter(Boolean);
  if (direct.length) return { listen: null, reasons: direct };
  // A recall or an edit otherwise goes where its message went.
  if (inherited !== undefined) return { listen: inherited, reasons: ['inherit'] };
  // A line that calls someone else does not continue the agent's exchange.
  const elsewhere = mention === 'other' || replyTo?.kind === 'user';
  const signals = [
    !elsewhere && stickyPerson() && 'sticky_person',
    !elsewhere && stickyThread() && 'sticky_thread',
    keywordMatch(event.content, keywords) && 'keyword',
    ownerMention && 'owner_mention',
  ].filter(Boolean);
  const keywordOnly = signals.length === 1 && signals[0] === 'keyword';
  if (signals.length && !(keywordOnly && cooled)) return { listen: 'pending', reasons: signals };
  const cooledDown = keywordOnly ? ['keyword_cooldown'] : [];
  if (level === 'all') return { listen: 'pending', reasons: [...cooledDown, 'level_all'] };
  if (level === 'smart') return { listen: 'judge', reasons: [...cooledDown, 'judge'] };
  return { listen: 'held', reasons: cooledDown.length ? cooledDown : ['no_signal'] };
}

// What the harness holds: the listen.json reader, the quiet-chat timing per
// scope, the keyword cooldown, and the judge. `release(scope)` must hand over
// the scope's waiting lines when the chat has gone quiet. `judge` is null or
// `{ ask, threshold, api, model }`, `ask` being listen-judge.mjs's judge;
// `profile(event)` is who the agent is for a line's chat, maybe a promise,
// awaited before the batch and its context are named; `isOwner(event)`
// marks the owner's lines for the judge; `tellOwner(key, text)` sends the
// owner a notice once per key.
export class Listen {
  constructor({
    file, store, agentName = null, mentionsOwner = () => false, release, now = Date.now, gate = {},
    judge = null, profile = () => ({}), isOwner = () => false, tellOwner = () => {}, logger = null, recordActivity = () => {},
  }) {
    this.file = file;
    this.store = store;
    this.agentName = agentName;
    this.mentionsOwner = mentionsOwner;
    this.release = release;
    this.now = now;
    this.judge = judge;
    this.profile = profile;
    this.isOwner = isOwner;
    this.tellOwner = tellOwner;
    this.logger = logger;
    this.recordActivity = recordActivity;
    // Seqs out with a question, so a later release does not ask again.
    this.judging = new Set();
    // The judge's failure streak: since when it fails, and the last error.
    this.failingSince = null;
    this.lastError = null;
    this.gate = new ReleaseGate({
      settleMs: SETTLE_MS,
      release: (scope) => {
        this.closeBatch(scope);
        this.release(scope);
      },
      ...gate,
    });
    // Scopes whose waiting lines include one that only a keyword woke.
    this.keywordWaiting = new Set();
    this.cooldownUntil = new Map();
  }

  verdict(event, { mention, replyTo }) {
    const level = this.file.level(event.chatId);
    const now = this.now();
    const target = actedOn(event);
    const row = target ? this.store.eventByMessageId(target, event.connectorInstance) : null;
    const where = { connector: event.connectorInstance, chatId: event.chatId };
    return {
      level,
      ...listenVerdict(event, {
        level, mention, replyTo,
        inherited: row ? row.listen : undefined,
        names: this.agentName ? [...this.file.names(), this.agentName] : this.file.names(),
        keywords: this.file.keywords(event.chatId),
        ownerMention: this.mentionsOwner(event),
        cooled: this.cooled(event.scopeKey),
        stickyPerson: () => Boolean(event.senderId)
          && this.store.answeredSender({ ...where, senderId: event.senderId, sinceMs: now - STICKY_PERSON_MS }),
        stickyThread: () => Boolean(event.threadId || event.threadRootId) && this.store.spokeInThread({
          ...where, threadId: event.threadId, threadRootId: event.threadRootId, sinceMs: now - STICKY_THREAD_MS,
        }),
      }),
    };
  }

  // A stored line waiting for a quiet chat ('pending' or 'judge'). Held lines
  // are not reported: they are not inputs and must not delay the lines that
  // wait.
  staged(event, { reasons }) {
    if (reasons.length === 1 && reasons[0] === 'keyword') this.keywordWaiting.add(event.scopeKey);
    this.gate.staged(event.scopeKey);
  }

  // A line woke the model at once in this scope; the caller hands over the
  // scope's waiting lines with it.
  woke(scope) {
    this.gate.released(scope);
    this.closeBatch(scope);
  }

  // Whether the scope's cooldown after a keyword-only wake runs.
  cooled(scope) {
    return (this.cooldownUntil.get(scope) ?? -Infinity) > this.now();
  }

  // A release ends the batch a keyword woke; the cooldown starts there.
  closeBatch(scope) {
    if (this.keywordWaiting.delete(scope)) this.cooldownUntil.set(scope, this.now() + COOLDOWN_MS);
  }

  // A batch of candidates only the judge can wake: ask it, off the ingress
  // queue, and pass the answer to `apply(rows, wake)`, which settles the rows
  // on that queue (and returns when it has). Rows already out with a
  // question are not asked about again.
  judgeBatch(scope, rows, apply) {
    const fresh = rows.filter((row) => !this.judging.has(row.seq));
    if (!fresh.length) return null;
    for (const row of fresh) this.judging.add(row.seq);
    // A failed settle is logged by the ingress queue; left unhandled it
    // would stop the daemon.
    return this.ask(scope, fresh).then((wake) => apply(fresh, wake)).finally(() => {
      for (const row of fresh) this.judging.delete(row.seq);
    }).catch(() => {});
  }

  // A release that only asked the judge woke nobody: no turn follows it to
  // wait for.
  judgeUnanswered(scope) {
    this.gate.unanswered(scope);
  }

  // Whether the batch should wake the model; false when the judge fails.
  // The judge's answer (probability, threshold, reason) goes to the log and
  // one activity row (on the batch's newest line), never to anything the
  // model reads; which lines were then routed is the harness's to log.
  async ask(scope, rows) {
    if (!this.judge) return false;
    const judge = this.judge;
    const { threshold, api, model } = judge;
    const newest = rows.at(-1);
    let context = [];
    let answer = null;
    let error = null;
    try {
      const profile = await this.profile(newest);
      context = this.contextBefore(rows[0], profile);
      if (judge !== this.judge) return false;
      // Scheduling identity stays out of the prompt. Threads in one group
      // share a slot, while matching chat ids in separate tenants do not.
      const group = JSON.stringify([newest.connectorInstance, newest.tenantKey, newest.chatId]);
      answer = await judge.ask({
        profile,
        context,
        messages: rows.map((row) => ({
          atMs: row.createTimeMs ?? row.receivedAtMs, sender: senderLabel(row), text: [row.title, row.content].filter(Boolean).join(' '),
          ...(this.isOwner(row) ? { owner: true } : {}),
        })),
      }, group);
    } catch (failure) {
      error = String(failure?.message ?? failure);
    }
    if (judge !== this.judge) return false;
    const wake = !error && answer.p >= threshold;
    this.judged(error);
    const p = answer?.p ?? null;
    const reason = answer?.reason ?? null;
    this.logger?.info('event_listen', {
      scopeRef: opaqueRef(scope), judged: rows.length, context: context.length, p, threshold, reason, ...(error ? { error } : { answer: wake ? 'yes' : 'no' }),
    });
    this.recordActivity('listen.judged', {
      summary: error ? `判断 ${rows.length} 条群消息失败：${error}`
        : `判断 ${rows.length} 条群消息：判定${wake ? '该叫醒' : '不必叫醒'}（${p} / 阈值 ${threshold}）`,
      status: error ? 'FAILED' : wake ? 'YES' : 'NO',
      conversationKey: newest.conversationKey,
      inboundSeq: newest.seq,
      metadata: { api, model, count: rows.length, context: context.length, p, threshold, reason, ...(error ? { error } : {}) },
    });
    return wake;
  }

  // The last JUDGE_CONTEXT lines of the batch's chat, or thread, before its
  // first line, oldest first, whatever the gate made of them, the agent's own
  // among them: the journal catch-up reads, without its bound at the last
  // input (a floor as high as the limit lifts it).
  contextBefore(first, profile) {
    const { rows } = this.store.catchUp({
      scopeKey: first.scopeKey, chatId: first.chatId, threadId: first.threadId ?? null, inboundSeq: first.seq,
      limit: JUDGE_CONTEXT, min: JUDGE_CONTEXT,
    });
    return rows.map((item) => {
      if (item.kind === 'outbound') return { atMs: item.atMs, sender: profile.name, text: item.text, agent: true };
      let message = null;
      try {
        message = item.metadata?.event ? normalizeEvent(item.metadata.event) : null;
      } catch { /* an older row: its text and sender still do */ }
      if (!message) return { atMs: item.atMs, sender: item.actor, text: item.text };
      return {
        atMs: item.atMs, sender: senderLabel(message), text: [message.title, message.content].filter(Boolean).join(' '),
        ...(this.isOwner(message) ? { owner: true } : {}),
      };
    });
  }

  // Tracks the failure streak; a success ends it. Once it has run for
  // JUDGE_FAILING_MS each failure tells the owner, keyed by the streak's
  // start, and tellOwner sends one notice per key.
  judged(error) {
    this.lastError = error;
    if (!error) {
      this.failingSince = null;
      return;
    }
    const now = this.now();
    this.failingSince ??= now;
    if (now - this.failingSince < JUDGE_FAILING_MS) return;
    const { api, model } = this.judge;
    this.tellOwner(String(this.failingSince),
      `群消息的判定后端（${api} · ${model}）已经连续约 10 分钟调用失败，最近一次：${error}。这期间判断相关时的群消息只作上下文，不会叫醒我；恢复后自动继续。`);
  }

  // The judge's part of /status: the backend and, when the last call failed,
  // its error. null without a judge.
  judgeStatus() {
    return this.judge ? { api: this.judge.api, model: this.judge.model, error: this.lastError } : null;
  }

  // The agent delivered a message in this scope.
  sent(scope) {
    this.gate.sent(scope);
  }

  // After a restart, lines left waiting have waited long enough.
  resume() {
    for (const scope of this.store.waitingListenScopes()) {
      this.gate.released(scope);
      this.release(scope);
    }
  }

  stop() {
    this.gate.stop();
  }
}
