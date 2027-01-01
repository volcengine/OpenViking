// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The Claude Code / Codex / TraeX hook of sealing (secret-sealing.mjs), for
// the router and workers alike. PreToolUse puts the values in place of the
// references the model wrote; PostToolUse gives the model the result with
// references. The daemon does both, so the hook holds no OpenViking key.
//
// A hook that fails lets the original through, so every failure here is an
// answer: a denied call, a withheld result.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionEndpoint, requestAction } from './actions/client.mjs';
import { isCoreTool } from './secret-sealing.mjs';
import { withheld } from '@openviking/agent-hook-lib/seal-core.mjs';

export const SEAL_HOOK = fileURLToPath(import.meta.url);
const HOOK_TIMEOUT_S = 60;
const REQUEST_TIMEOUT_MS = 45_000;

// `codex`: Codex and TraeX replace a result by blocking it with a reason;
// Claude Code takes an output in the tool's own shape.
export function sealHookCommand({ codex = false } = {}) {
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(SEAL_HOOK)}${codex ? ' --codex' : ''}`;
}

export function sealHookGroup(options) {
  return { hooks: [{ type: 'command', command: sealHookCommand(options), timeout: HOOK_TIMEOUT_S }] };
}

// Claude Code settings `hooks` with the sealing hook added when it is on.
export function withSealHooks(config, hooks = {}) {
  if (!config.sealSecrets) return hooks;
  const add = (event) => [...(hooks[event] ?? []), sealHookGroup()];
  return { ...hooks, PreToolUse: add('PreToolUse'), PostToolUse: add('PostToolUse') };
}

// The same as Codex / TraeX `-c` overrides. One override sets an event's whole
// list, so the commands the caller has on these events are passed in.
export function codexHookArgs(config, commands = {}) {
  const groups = Object.fromEntries(Object.entries(commands).map(([event, command]) => [event, [command]]));
  if (config.sealSecrets) {
    for (const event of ['PreToolUse', 'PostToolUse']) (groups[event] ??= []).push({ command: sealHookCommand({ codex: true }), timeout: HOOK_TIMEOUT_S });
  }
  return Object.entries(groups).flatMap(([event, hooks]) => ['-c', `hooks.${event}=[${hooks.map(({ command, timeout }) =>
    `{hooks=[{type="command",command=${JSON.stringify(command)}${timeout ? `,timeout=${timeout}` : ''}}]}`).join(',')}]`]);
}

export async function askSealer(body, endpoint = actionEndpoint('hook')) {
  const response = await requestAction(endpoint, 'POST', '/v1/secrets', body, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(response.error || 'sealing unavailable');
  return response.result;
}

// Every text of a result replaced, in the shape the tool gave it.
function withheldLike(value, text) {
  if (typeof value === 'string') return value ? text : value;
  if (Array.isArray(value)) return value.map((item) => withheldLike(item, text));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === 'type' ? item : withheldLike(item, text)]));
  }
  return value;
}

export async function sealHookOutput(event, { codex = false, ask = askSealer } = {}) {
  const name = event?.hook_event_name;
  const tool = event?.tool_name;
  // Core tools keep references and answer sealed (actions/api.mjs).
  if (isCoreTool(tool)) return null;
  if (name === 'PreToolUse') {
    if (!JSON.stringify(event.tool_input ?? null).includes('{{ov_privacy:')) return null;
    let answer;
    try { answer = await ask({ op: 'unseal', tool, value: event.tool_input }); } catch {
      answer = { deny: 'OpenViking blocked this tool call: the daemon could not put the secret values in place of the references. The tool did not run. Try again later.' };
    }
    if (answer.deny) {
      return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: answer.deny } };
    }
    return answer.replaced
      ? { hookSpecificOutput: { hookEventName: name, permissionDecision: 'allow', updatedInput: answer.value } } : null;
  }
  if (name !== 'PostToolUse' || event.tool_response == null) return null;
  let answer;
  try { answer = await ask({ op: 'seal', tool, value: event.tool_response }); } catch {
    answer = { withheld: withheld('the daemon did not answer') };
  }
  if (!answer.withheld && JSON.stringify(answer.value) === JSON.stringify(event.tool_response)) return null;
  if (codex) {
    return { decision: 'block', reason: answer.withheld
      ?? (typeof answer.value === 'string' ? answer.value : JSON.stringify(answer.value)) };
  }
  return { hookSpecificOutput: { hookEventName: name,
    updatedToolOutput: answer.withheld ? withheldLike(event.tool_response, answer.withheld) : answer.value } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === SEAL_HOOK) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', async () => {
    let event;
    try { event = JSON.parse(input); } catch { process.stderr.write('Invalid seal hook input'); process.exitCode = 2; return; }
    const output = await sealHookOutput(event, { codex: process.argv.includes('--codex') });
    if (output) process.stdout.write(JSON.stringify(output));
  });
}
