// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { cognitionHistoryPrefix } from '../cognition.mjs';
import { safeError as safe } from '../logger.mjs';
import { composeTurnInput } from '../runtime-input.mjs';

// The inbound seqs a turn-end callback and an activity row report for `items`.
export function inboundSeqsOf(items) {
  return [...new Set(items.map((item) => item.seq).filter((seq) => seq != null))];
}

// Which native session a runtime owns and how far that session has read the
// cognition journal.
//
// - `sessionId`: the native session inputs go to, or null.
// - `syncedThroughSeq`: the watermark, the journal seq through which that
//   session has accepted input. It moves at the end of a turn and is what the
//   store publishes with the session.
// - `catchUpOwed`: the session does not hold the journal yet (it is fresh, or
//   was never prompted), so its next prompt starts with the catch-up, the
//   journal's recent history (cognition.mjs).
// - `ready`: the CLI holds a transcript for the session. Most CLIs create one
//   with the session; one that only names it until the first prompt arrives
//   (Claude's `--session-id`) has nothing to resume before a prompt was
//   acknowledged, and the store is told so (`sessionReady`).
// - `published`: this runtime's session is the one the store names. A staged
//   runtime (a replacement being prepared) is not published until activated:
//   it writes nothing to the store.
//
// The store's writes are compare-and-set on the owner (runtime, authority
// token, session, epoch): a runtime that lost authority in the meantime
// changes nothing, which is logged and otherwise ignored.
export class SessionLedger {
  constructor({ runtime, reliableCompactionEvents, store, logger, policyHash, epoch, authorityToken, published, allowResume, syncedThroughSeq }) {
    this.runtime = runtime;
    this.reliableCompactionEvents = reliableCompactionEvents;
    this.resetPreferences();
    this.store = store;
    this.logger = logger;
    this.policyHash = policyHash;
    this.epoch = epoch;
    this.authorityToken = authorityToken;
    this.published = published;
    this.allowResume = allowResume;
    this.syncedThroughSeq = syncedThroughSeq;
    this.sessionId = null;
    this.ready = false;
    this.catchUpOwed = false;
  }

  get descriptor() {
    return {
      runtime: this.runtime,
      sessionId: this.sessionId,
      policyHash: this.policyHash,
      epoch: this.epoch,
      syncedThroughSeq: this.syncedThroughSeq,
      sessionReady: this.ready,
    };
  }

  _owner() {
    return {
      runtime: this.runtime,
      authorityToken: this.authorityToken,
      sessionId: this.sessionId,
      epoch: this.epoch,
    };
  }

  // ---- which session ---------------------------------------------------------

  // At start. The session the store names is resumed when it is this
  // runtime's, was started under the same policy (text, workspace, policy
  // version) and cognition epoch, and was not stopped in the middle of a turn.
  adoptPublished() {
    const stored = this.store.getGlobalSession();
    const resumable = this.allowResume
      && Boolean(stored.sessionId)
      && stored.sessionReady
      && stored.policyHash === this.policyHash
      && stored.runtime === this.runtime
      && stored.epoch === this.epoch;
    if (resumable) {
      this.sessionId = stored.sessionId;
      this.ready = true;
      this.syncedThroughSeq = stored.syncedThroughSeq;
    }
    this.catchUpOwed = !resumable;
  }

  // The session a new process is asked to resume: one the CLI has a
  // transcript for. A session it never had a prompt in is replaced by a fresh
  // one instead.
  get resumeId() {
    return this.ready ? this.sessionId : null;
  }

  // The session a newly connected process serves: the one that was resumed,
  // or a fresh one. A fresh session, and a resumed one whose transcript is
  // empty, has read none of the journal.
  adoptSession({ sessionId, empty, ready = true }, resumed) {
    this.resetPreferences();
    this.sessionId = sessionId;
    this.ready = resumed || ready;
    if (!resumed) this.syncedThroughSeq = 0;
    if (!resumed || empty) this.catchUpOwed = true;
  }

  // The process died in the middle of a turn. Whether the transcript took the
  // turn's input cannot be known: the session is never resumed, and the fresh
  // one that replaces it reads the journal from the start.
  loseSession() {
    this.resetPreferences();
    this.markUnresumable();
    this.sessionId = null;
    this.ready = false;
    this.syncedThroughSeq = 0;
    this.catchUpOwed = true;
  }

  // ---- the store -------------------------------------------------------------

  publish() {
    if (!this.published) return;
    try {
      const published = this.store.publishOwnedSession({
        ...this._owner(),
        policyHash: this.policyHash,
        acceptedThroughSeq: this.syncedThroughSeq,
        sessionReady: this.ready,
      });
      if (!published) this.logger.info(`${this.runtime}_session_publish_stale`);
    } catch (error) {
      this.logger.warn(`${this.runtime}_session_persist_failed`, { error: safe(error) });
    }
  }

  // The CLI has a prompt of the session in its transcript: from now on there
  // is something to resume.
  acknowledged() {
    if (this.ready) return;
    this.ready = true;
    this.publish();
  }

  markUnresumable() {
    if (!this.published || !this.sessionId) return;
    try {
      const marked = this.store.markOwnedSessionUnresumable(this._owner());
      if (!marked) this.logger.info(`${this.runtime}_session_unresumable_stale`);
    } catch (error) {
      this.logger.warn(`${this.runtime}_session_unresumable_failed`, { error: safe(error) });
    }
  }

  // The journal acknowledgement at the end of a turn, a failed one included:
  // the session has the turn's input through `throughSeq`.
  accept(throughSeq) {
    const accepted = !this.published
      || this.store.advanceOwnedSessionAcceptance({ ...this._owner(), acceptedThroughSeq: throughSeq });
    if (!accepted) {
      this.logger.info(`${this.runtime}_session_acceptance_stale`, { acceptedThroughSeq: throughSeq });
      return false;
    }
    this.syncedThroughSeq = Math.max(this.syncedThroughSeq, throughSeq);
    return true;
  }

  // Object identity fences a late turn end after compaction. Nothing here
  // survives a process restart, even when it resumes the same session id.
  resetPreferences() {
    this.preferenceContext = {};
  }

  rememberPreferences(prompt) {
    if (prompt.context === this.preferenceContext) this.preferenceContext.last = prompt.preferences;
  }

  // A taken steer can still be dropped. Only reuse what the acknowledged
  // opening prompt and every possible subsequent prefix agree on.
  priorPreferences(context, preceding) {
    if (!context) return null;
    if (!preceding) return context.last;
    const first = preceding[0]?.preferences;
    if (!first) return null;
    const prior = { ...first };
    for (const { context: generation, preferences } of preceding) {
      if (generation !== context || !preferences || preferences.revision !== first.revision) return null;
      if (preferences.owner !== first.owner) prior.owner = null;
      if (preferences.senderKey !== first.senderKey || preferences.sender !== first.sender
        || preferences.line !== first.line) prior.senderKey = null;
    }
    return prior;
  }

  // ---- prompts ---------------------------------------------------------------

  // The next prompt for `items`: the catch-up when it is owed, then the input
  // lines. It takes the catch-up, which `putBack` returns if the CLI never had
  // the prompt. `afterSeq` is how far
  // the journal is already in the session: the watermark for a prompt that
  // opens a turn, and what the turn has been given so far for a steer.
  // Throws, taking nothing, when the journal cannot be read.
  compose(items, afterSeq, { seenSkills = null, preceding } = {}) {
    const seqs = inboundSeqsOf(items);
    const context = this.reliableCompactionEvents && this.sessionId ? this.preferenceContext : null;
    const previous = this.priorPreferences(context, preceding);
    const { text: input, skillKeys, preferences, reports } = composeTurnInput(items, { seen: seenSkills, previous });
    const hasSkills = skillKeys.length > 0;
    let throughSeq = afterSeq;
    let history = '';
    if (this.catchUpOwed) {
      // The catch-up ends where this prompt's own lines begin.
      const firstSeq = seqs.length > 0 ? Math.min(...seqs) : null;
      const before = this.store.cognitionJournalBeforeInbound(firstSeq, this.epoch);
      ({ throughSeq, text: history } = cognitionHistoryPrefix(this.store, this.epoch, before));
    }
    for (const seq of seqs) {
      throughSeq = Math.max(throughSeq, this.store.cognitionJournalSeqForInbound(seq, this.epoch));
    }
    const prompt = { items, seqs, input, context, preferences, reports, throughSeq, catchUp: this.catchUpOwed, hasSkills, skillKeys };
    this.catchUpOwed = false;
    prompt.body = history ? `${history}\n${input}` : input;
    return prompt;
  }

  // The CLI never had this prompt: the catch-up it carried is owed to the next one.
  putBack({ catchUp }) {
    if (catchUp) this.catchUpOwed = true;
  }
}
