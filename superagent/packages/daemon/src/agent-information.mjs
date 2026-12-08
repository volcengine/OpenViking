// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

export class AgentInformation {
  constructor(adapters) {
    this.adapters = new Map(Object.entries(adapters));
  }

  track(runtime, scope, sessionId) {
    this.adapters.get(runtime)?.track?.(scope, sessionId);
  }

  record(runtime, scope, sample) {
    this.adapters.get(runtime)?.record?.(scope, sample);
  }

  async snapshot({ runtime = null, model = null } = {}) {
    const usage = [];
    for (const [source, adapter] of this.adapters) {
      // Adapters count this process's observed requests and report coverage.
      // Input includes cache reads and writes; cachedInput is the read subset.
      const { startedAt, status, primary, worker, latestPrimaryModel } = await adapter.snapshot();
      if (source === runtime) model ||= latestPrimaryModel ?? null;
      if (source === runtime || status !== 'unavailable') {
        const totalTokens = status === 'unavailable' ? null : primary.input + primary.output + worker.input + worker.output;
        usage.push({ runtime: source, startedAt, status, totalTokens, primary, worker });
      }
    }
    return { runtime, model, usage };
  }
}
