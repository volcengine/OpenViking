// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// How long one of the agent's own MCP tools may run before DSH is told to give
// up on it. One number for the whole server, because that is what the same
// server gets on every other runtime: Codex is launched with
// `tool_timeout_sec = max(10, ceil(sendTimeoutMs/1000) + 5)`
// (runtime/drivers/app-server.mjs), Pi with the same in seconds (pi.mjs), and
// OpenCode with `max(10_000, sendTimeoutMs + 5_000)` (opencode.mjs).
//
// The deadline is per call, not per turn: a model that makes ten slow calls
// still holds the turn for ten budgets. What it reaches is the case no backend
// budget covers, a call that never settles at all.
//
// It is cooperative: dsh-tool-call-timeout-policy aborts the call's signal and
// reports TOOL_TIMEOUT once the call has let go. The action itself keeps
// running in the daemon, so a timed-out write may still land; a tool whose
// retry would repeat it has to say so in the error the model reads.

/**
 * @param {number|undefined} sendTimeoutMs - the daemon's connector budget.
 * @returns {number} milliseconds for `ToolDefinition.timeoutMs`.
 */
export function mcpToolTimeoutMs(sendTimeoutMs) {
  return Math.max(10_000, (sendTimeoutMs ?? 30_000) + 5_000);
}
