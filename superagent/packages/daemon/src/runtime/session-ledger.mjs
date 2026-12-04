// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { cognitionHistoryPrefix } from '../cognition.mjs';
import { safeError as safe } from '../logger.mjs';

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
//   was never prompted), so its next prompt starts with the catch-up, OpenViking's
//   recent history (cognition.mjs).
// - `notice`: one daemon line for the front of the next prompt.
// - `published`: this runtime's session is the one the store names. A staged
//   runtime (a replacement being prepared) is not published until activated:
//   it writes nothing to the store.
//
// The store's writes are compare-and-set on the owner (runtime, authority
// token, session, epoch): a runtime that lost authority in the meantime
// changes nothing, which is logged and otherwise ignored.
export class SessionLedger {
  constructor({ runtime, store, logger, policyHash, epoch, authorityToken, published, allowResume, syncedThroughSeq }) {
    this.runtime = runtime;
    this.store = store;
    this.logger = logger;
    this.policyHash = policyHash;
    this.epoch = epoch;
    this.authorityToken = authorityToken;
    this.published = published;
    this.allowResume = allowResume;
    this.syncedThroughSeq = syncedThroughSeq;
    this.sessionId = null;
    this.catchUpOwed = false;
    this.notice = null;
  }

  get descriptor() {
    return {
      runtime: this.runtime,
      sessionId: this.sessionId,
      policyHash: this.policyHash,
      epoch: this.epoch,
      syncedThroughSeq: this.syncedThroughSeq,
      sessionReady: this.sessionId !== null,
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
      this.syncedThroughSeq = stored.syncedThroughSeq;
    }
    this.catchUpOwed = !resumable;
  }

  // The session a newly connected process serves: the one that was resumed,
  // or a fresh one. A fresh session, and a resumed one whose transcript is
  // empty, has read none of the journal.
  adoptSession({ sessionId, empty }, resumed) {
    this.sessionId = sessionId;
    if (!resumed) this.syncedThroughSeq = 0;
    if (!resumed || empty) this.catchUpOwed = true;
  }

  // The process died in the middle of a turn. Whether the transcript took the
  // turn's input cannot be known: the session is never resumed, and the fresh
  // one that replaces it reads the journal from the start.
  loseSession() {
    this.markUnresumable();
    this.sessionId = null;
    this.syncedThroughSeq = 0;
    this.catchUpOwed = true;
  }

  // A rotation prepares a fresh session next to this one and may still be
  // cancelled: `snapshot` is what `restore` brings back.
  snapshot() {
    return Object.freeze({
      sessionId: this.sessionId,
      syncedThroughSeq: this.syncedThroughSeq,
      catchUpOwed: this.catchUpOwed,
    });
  }

  restore({ sessionId, syncedThroughSeq, catchUpOwed }) {
    this.sessionId = sessionId;
    this.syncedThroughSeq = syncedThroughSeq;
    this.catchUpOwed = catchUpOwed;
  }

  // A committed rotation: the store has already made the prepared session the
  // published one under this cognition. It has read nothing; whether it is
  // told the earlier context is the coordinator's decision.
  adoptCognition({ epoch, authorityToken }, { catchUp }) {
    this.epoch = epoch;
    this.authorityToken = authorityToken;
    this.syncedThroughSeq = 0;
    this.catchUpOwed = catchUp;
  }

  // ---- the store -------------------------------------------------------------

  publish() {
    if (!this.published) return;
    try {
      const published = this.store.publishOwnedSession({
        ...this._owner(),
        policyHash: this.policyHash,
        acceptedThroughSeq: this.syncedThroughSeq,
        sessionReady: true,
      });
      if (!published) this.logger.info(`${this.runtime}_session_publish_stale`);
    } catch (error) {
      this.logger.warn(`${this.runtime}_session_persist_failed`, { error: safe(error) });
    }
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
      return;
    }
    this.syncedThroughSeq = Math.max(this.syncedThroughSeq, throughSeq);
  }

  // ---- prompts ---------------------------------------------------------------

  // OpenViking's recent history is fetched ahead of the prompt that carries
  // it, so composing a prompt stays synchronous. The store has the method
  // when the OpenViking context transport is running (ov-session-context.mjs).
  async prepareContext() {
    await this.store.prepareOVContext?.(this.epoch);
  }

  async prepareCatchUp() {
    if (this.catchUpOwed) await this.prepareContext();
  }

  // The next prompt for `items`: the catch-up when it is owed, the notice,
  // then the input lines. It takes the notice and the catch-up, which
  // `putBack` returns if the CLI never had the prompt. `afterSeq` is how far
  // the journal is already in the session: the watermark for a prompt that
  // opens a turn, and what the turn has been given so far for a steer.
  // Throws, taking nothing, when the catch-up is owed but was not prepared.
  compose(items, afterSeq) {
    const seqs = inboundSeqsOf(items);
    const input = items.map((item) => item.text).join('\n');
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
    const prompt = { items, seqs, input, throughSeq, catchUp: this.catchUpOwed, notice: this.notice };
    this.catchUpOwed = false;
    this.notice = null;
    prompt.body = prompt.notice ? `${prompt.notice}\n${input}` : input;
    if (history) prompt.body = `${history}\n${prompt.body}`;
    return prompt;
  }

  // The CLI never had this prompt: what it carried is owed to the next one.
  // A notice set since then stays.
  putBack({ catchUp, notice }) {
    if (catchUp) this.catchUpOwed = true;
    this.notice ??= notice;
  }
}
