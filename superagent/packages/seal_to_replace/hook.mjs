// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// The Claude Code / Codex / TraeX hook: hook.mjs <ovcli.conf> <keep> [--codex].
// PreToolUse gives the tool the values, PostToolUse gives the model references.

import { SealToReplace } from './index.mjs';

const [configPath, keep, codex] = process.argv.slice(2);
const sealer = new SealToReplace({ configPath });

async function answer({ hook_event_name: event, tool_name: tool, tool_input: input, tool_response: result }) {
  if (keep && String(tool).includes(keep)) return null;
  if (event === 'PreToolUse') {
    const { deny, replaced, value } = await sealer.unseal(tool, input);
    if (deny) return { hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: deny } };
    return replaced ? { hookSpecificOutput: { hookEventName: event, permissionDecision: 'allow', updatedInput: value } } : null;
  }
  if (event !== 'PostToolUse' || result == null) return null;
  const sealed = await sealer.seal(result);
  if (sealed === result) return null;
  // Codex and TraeX replace a result by blocking it with a reason.
  return codex ? { decision: 'block', reason: typeof sealed === 'string' ? sealed : JSON.stringify(sealed) }
    : { hookSpecificOutput: { hookEventName: event, updatedToolOutput: sealed } };
}

let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
const output = await answer(JSON.parse(input));
if (output) process.stdout.write(JSON.stringify(output));
