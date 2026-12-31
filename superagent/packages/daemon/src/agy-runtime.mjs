// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The closing line of a turn whose agent loop failed: agy reports nothing
// else, neither over ACP (runtime/drivers/agy.mjs) nor in a worker's one-shot
// run (worker-executor.mjs).
export const AGENT_TERMINATED = '⚠ Agent execution terminated due to error.';

// The oldest agy OpenViking SuperAgent drives. Before 1.5.26 `agy acp` put the
// full schema of every tool of a client's MCP server into the prompt and, past
// its customization token budget, dropped tools for the whole session: the
// largest went first, and those were send_message and reply_message, so the
// router could react but not reply. 1.5.26 loads them lazily through
// call_mcp_tool. There is no upper bound: a newer agy that breaks the adapter
// fails this same handshake with its own reason.
export const AGY_MINIMUM = '1.5.26';
export const AGY_UPDATE_COMMAND = 'agy update';

function parseAgyVersion(value) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? ''));
  return match ? { raw: match[0], parts: match.slice(1).map(Number) } : null;
}

// Why an agy of this version (the initialize answer's agentInfo.version, or
// what `agy --version` prints) is refused, or '' when it is new enough. An
// unreadable version is refused too: the tools it would drop go silently.
export function agyVersionProblem(value) {
  const version = parseAgyVersion(value);
  const minimum = parseAgyVersion(AGY_MINIMUM).parts;
  const advice = `OpenViking SuperAgent requires agy ${AGY_MINIMUM} or newer, `
    + `older releases drop tools past their prompt budget; run ${AGY_UPDATE_COMMAND}`;
  if (!version) return `cannot read the agy version; ${advice}`;
  for (const [index, part] of version.parts.entries()) {
    if (part !== minimum[index]) return part > minimum[index] ? '' : `agy ${version.raw} is too old; ${advice}`;
  }
  return '';
}

// What an `agy acp` initialize answer must show before OpenViking SuperAgent drives it: the
// adapter delivers the conversation policy through the appended system prompt,
// so an agent without it would run with no policy at all, and the version must
// be at least AGY_MINIMUM. Shared with setup's probe, which must not load the
// daemon adapter. Returns '' when acceptable.
export function agyHandshakeProblem(result) {
  if (!/antigravity/i.test(result?.agentInfo?.name ?? '')) return 'unrecognised ACP agent';
  if (result?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true) {
    return 'this agy cannot append a system prompt; update Antigravity';
  }
  return agyVersionProblem(result.agentInfo.version);
}
