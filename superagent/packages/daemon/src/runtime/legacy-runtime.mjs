// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The contract (contract.mjs) for the runtime classes that are not on the
// engine yet. Each keeps its own protocol state machine and implements the
// rest of the contract under the same names; what they spell differently is
// named here once, over the fields every one of them keeps: `queue` (batches
// of delivery items), `turnNotice`, `needsHistoryPrefix`, `model`, `effort`,
// `cognitionEpoch`, `authorityToken`, `syncedThroughSeq`. Deleted when the last
// of them moves to the engine.
export class LegacyRuntime {
  submit(items, { admission = 'enqueue' } = {}) {
    if (items.length === 0) return { accepted: false, reason: 'empty-batch' };
    if (admission === 'claim-if-idle') {
      return this.tryStartBatch(items) === false
        ? { accepted: false, reason: 'busy' }
        : { accepted: true, disposition: 'started' };
    }
    // An enqueue is refused only by a runtime that is stopping.
    return this.deliverBatch(items) === false
      ? { accepted: false, reason: 'stopping' }
      : { accepted: true, disposition: 'enqueued' };
  }

  takeQueued() { return this.queue.splice(0).flat(); }

  setTurnNotice(text) { this.turnNotice = text || null; }

  // The flag is set before activateSession(), which may drain into a prompt.
  activate({ catchUp }) {
    if (!catchUp) this.needsHistoryPrefix = false;
    this.activateSession();
  }

  async prepareInputContext() {
    if (this.needsHistoryPrefix) await this.store.prepareOVContext?.(this.cognitionEpoch);
  }

  // Desired state only: each class compares it with what its CLI runs and
  // applies the difference before its next turn.
  applySettings({ model = this.model, effort = this.effort } = {}) {
    this.model = model;
    this.effort = effort;
  }

  prepareSession() { return this.prepareSessionRotation(); }

  // The store's compare-and-set has already published the session, hence
  // `persist: false`.
  commitSession(prepared, { cognition, catchUp }) {
    this.cognitionEpoch = cognition.epoch;
    this.authorityToken = cognition.authorityToken;
    this.syncedThroughSeq = 0;
    return this.commitSessionRotation(prepared, { persist: false, preserveContext: catchUp });
  }

  async cancelSession() { await this.cancelSessionRotation(); }
}
