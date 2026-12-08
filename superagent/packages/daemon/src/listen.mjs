// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { ReleaseGate } from './release-gate.mjs';
import { keywordMatch, nameMatch } from './listen-config.mjs';

// The listen gate: which group lines wake the model. A line that is plainly
// for the agent wakes it at once; a line with another reason to look, or any
// line in a chat set to `all`, waits until the chat is quiet and then goes
// with the others that waited; the rest stay context only. A level decides
// only whether the model is woken, never whether it speaks. The database is
// the record of what waits (connector_events.listen); this module holds only
// the timing and the keyword cooldown, both lost on restart by design.

export const SETTLE_MS = 3_000;
const STICKY_PERSON_MS = 30 * 60_000;
const STICKY_THREAD_MS = 8 * 60 * 60_000;
const KEYWORD_COOLDOWN_MS = 10 * 60_000;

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
// when the chat is quiet) or 'held' (context only), with the reasons that
// decided it. `inherited` is the listen value of the row a recall or edit
// acts on, undefined when there is none; an edit that now addresses the agent
// wakes it all the same. The sticky checks are functions
// because they read the database and are needed only when nothing plainer
// decides.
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
  return { listen: 'held', reasons: cooledDown.length ? cooledDown : ['no_signal'] };
}

// What the harness holds: the listen.json reader, the quiet-chat timing per
// scope, and the keyword cooldown. `release(scope)` must hand over the
// scope's waiting lines when the chat has gone quiet.
export class Listen {
  constructor({ file, store, agentName = null, mentionsOwner = () => false, release, now = Date.now, gate = {} }) {
    this.file = file;
    this.store = store;
    this.agentName = agentName;
    this.mentionsOwner = mentionsOwner;
    this.release = release;
    this.now = now;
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
        cooled: (this.cooldownUntil.get(event.scopeKey) ?? -Infinity) > now,
        stickyPerson: () => Boolean(event.senderId)
          && this.store.answeredSender({ ...where, senderId: event.senderId, sinceMs: now - STICKY_PERSON_MS }),
        stickyThread: () => Boolean(event.threadId || event.threadRootId) && this.store.spokeInThread({
          ...where, threadId: event.threadId, threadRootId: event.threadRootId, sinceMs: now - STICKY_THREAD_MS,
        }),
      }),
    };
  }

  // A stored line waiting for a quiet chat. Held lines are not reported:
  // they are not inputs and must not delay the lines that wait.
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

  // A release ends the batch a keyword woke; the cooldown starts there.
  closeBatch(scope) {
    if (this.keywordWaiting.delete(scope)) this.cooldownUntil.set(scope, this.now() + KEYWORD_COOLDOWN_MS);
  }

  // The agent delivered a message in this scope.
  sent(scope) {
    this.gate.sent(scope);
  }

  // After a restart, lines left waiting have waited long enough.
  resume() {
    for (const scope of this.store.pendingListenScopes()) {
      this.gate.released(scope);
      this.release(scope);
    }
  }

  stop() {
    this.gate.stop();
  }
}
