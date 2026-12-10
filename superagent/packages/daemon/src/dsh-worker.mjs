// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshHost } from './dsh-host/manager.mjs';
import { turnFailure } from './runtime-input.mjs';

// WorkerExecutor owns a logical channel; the instance owns the DSH host.
export async function dshWorkerCommand({ config, task, prompt, authority, model, effort, policy, scratch }) {
  const host = await dshHost(config).prepare();
  return host.issue({ role: 'worker', owner: `task:${task.id}`, kind: 'task', policy, cwd: task.workdir,
    socketPath: config.actionSocketPath, authority,
    // The daemon knows what this run carries: the turn the session lost, or new
    // input of its own.
    resumeContinuation: task.continuesTurn !== false }, scratch,
  { prompt, model, effort, sessionId: task.native_session || null });
}

export function dshWorkerReader() {
  const state = { text: '', error: null, nativeSession: null,
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 } };
  let final = false;
  let failure = null;
  return {
    state,
    get failure() { return failure; },
    get incompleteError() { return final ? null : 'dsh exited without a final event'; },
    line(event) {
      if (event.type === 'session') state.nativeSession = event.sessionId;
      if (event.type === 'status' && event.phase === 'step_end' && event.usage) {
        state.usage.inputTokens += (event.usage.inputTokens || 0) + (event.usage.cacheReadTokens || 0);
        state.usage.cachedInputTokens += event.usage.cacheReadTokens || 0;
        state.usage.outputTokens += event.usage.outputTokens || 0;
        state.usage.reasoningTokens += event.usage.reasoningTokens || 0;
      }
      if (event.type === 'error') state.error = event.message || 'dsh failed';
      if (event.type !== 'final') return;
      final = true;
      state.text = event.text || '';
      state.nativeSession = event.sessionId || state.nativeSession;
      if (event.reason?.kind !== 'completed') {
        state.error = event.reason?.error?.message || `dsh turn ended: ${event.reason?.kind || 'missing terminal event'}`;
        failure = turnFailure({ status: event.reason?.error?.status, code: event.reason?.error?.code });
      }
    },
  };
}
