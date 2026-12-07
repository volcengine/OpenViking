// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The contract (contract.mjs) for the runtime classes that are not on the
// engine yet. Each keeps its own protocol state machine and implements the
// rest of the contract under the contract's names; the three members they
// spell differently are named here once, over fields every one of them
// keeps: `needsHistoryPrefix`, `model`, `effort`. Deleted when the last of
// them moves to the engine.
export class LegacyRuntime {
  submit(items, { admission = 'enqueue' } = {}) {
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

  // A class that tracks its turn's inputs overrides this (dsh/turn.mjs).
  hasTurnInput() { return false; }

  // The flag is set before activateSession(), which may drain into a prompt.
  activate({ catchUp }) {
    if (!catchUp) this.needsHistoryPrefix = false;
    this.activateSession();
  }

  // Desired state only: each class compares it with what its CLI runs and
  // applies the difference before its next turn.
  applySettings({ model = this.model, effort = this.effort } = {}) {
    this.model = model;
    this.effort = effort;
  }
}
