// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

export class AgentInformation {
  constructor(adapters) {
    this.adapters = new Map(Object.entries(adapters));
  }

  track(runtime, scope, sessionId) {
    this.adapters.get(runtime)?.track(scope, sessionId);
  }

  async snapshot({ runtime = null, model = null } = {}) {
    const usage = [];
    for (const [source, adapter] of this.adapters) {
      // An adapter reports this process's usage with primary and worker totals
      // (requests, input, cachedInput, output) and a coverage status.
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
