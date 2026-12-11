// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The closing line of a turn whose agent loop failed: agy reports nothing
// else, neither over ACP (runtime/drivers/agy.mjs) nor in a worker's one-shot
// run (worker-executor.mjs).
export const AGENT_TERMINATED = '⚠ Agent execution terminated due to error.';

// What an `agy acp` initialize answer must show before OpenViking SuperAgent drives it: the
// adapter delivers the conversation policy through the appended system prompt,
// so an agent without it would run with no policy at all. Shared with setup's
// probe, which must not load the daemon adapter. Returns '' when acceptable.
export function agyHandshakeProblem(result) {
  if (!/antigravity/i.test(result?.agentInfo?.name ?? '')) return 'unrecognised ACP agent';
  if (result?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true) {
    return 'this agy cannot append a system prompt; update Antigravity';
  }
  return '';
}

// Whether an agy of this version (the initialize answer's agentInfo.version)
// hands a live turn over to a newer session/prompt, so mid-turn input can go
// straight in (measured on 1.5.21). Older or unreadable versions get it as the
// next turn instead.
export function agyCanSteer(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof version === 'string' ? version.trim() : '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major !== 1) return major > 1;
  return minor !== 5 ? minor > 5 : patch >= 20;
}
