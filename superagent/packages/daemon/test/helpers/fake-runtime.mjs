// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { getRuntimeDefinition } from '../../src/runtime-catalog.mjs';

// A runtime with no CLI behind it: every member of src/runtime/contract.mjs as
// a plain writable field, so a coordinator test replaces exactly the one it
// scripts. `options` are the constructor options AgentRuntime passes. Accepted
// batches are kept in `submitted`.
export function fakeRuntime(runtime, options = {}) {
  return {
    runtime,
    capabilities: getRuntimeDefinition(runtime).capabilities,
    threadId: `${runtime}-session`,
    model: options.model ?? options.initialModel ?? '',
    resolvedModel: '',
    effort: 'medium',
    state: { connected: false, activeTurn: 0, queued: 0 },
    turnInProgress: false,
    modelWorking: false,
    turnStartedAtMs: null,
    options,
    submitted: [],
    get sessionDescriptor() {
      return {
        runtime,
        sessionId: this.threadId,
        policyHash: `${runtime}-policy`,
        epoch: options.cognitionEpoch,
        syncedThroughSeq: 0,
        sessionReady: true,
      };
    },
    async start() { this.state.connected = true; },
    async stop() { this.state.connected = false; },
    activate() {},
    submit(items) {
      this.submitted.push(items);
      return { accepted: true, disposition: 'enqueued' };
    },
    cancelTurn() { return false; },
    async interruptTurn() {},
    async listModels() { return [{ id: this.model || 'gpt-5.6-sol', isDefault: true, efforts: ['medium', 'high'] }]; },
    applySettings({ model = this.model, effort = this.effort }) {
      this.model = model;
      this.effort = effort;
    },
  };
}
