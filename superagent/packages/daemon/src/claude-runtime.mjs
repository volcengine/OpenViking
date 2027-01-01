// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { agentCliCommands } from './agent-clis.mjs';
import { sanitizeAgentChildEnv } from './process-utils.mjs';

// What the daemon's Claude driver and a worker's one-shot `claude -p` both
// need to know about Claude Code, kept apart from the driver so that the
// worker does not load it.

// The flags the daemon passes on every start, checked against `claude --help`
// before the first launch. `--permission-prompts none` (Claude Code 2.1.259)
// is what makes the CLI deny an unanswered prompt itself.
export const CLAUDE_PREFLIGHT_FLAGS = Object.freeze([
  '--input-format', '--output-format', '--resume', '--session-id', '--mcp-config',
  '--dangerously-skip-permissions', '--disallowed-tools', '--effort',
  '--append-system-prompt', '--no-chrome', '--model', '--print', '--permission-prompts', '--settings',
]);

// The environment a Claude child gets: the sanitized one, without the marker
// that makes Claude Code refuse to start inside another Claude Code session.
export function sanitizeClaudeEnv(environment, profile = '', actions = null, config = {}) {
  return sanitizeAgentChildEnv(environment, { profile, stripClaudeCode: true, actions, cliBins: agentCliCommands(config).map(({ bin }) => bin) });
}

/**
 * Map the `models` of an `initialize` control response to the runtime's model
 * list (`listModels()` entries). `value` is the alias the CLI takes
 * (`sonnet`), `resolvedModel` the version behind it.
 */
export function parseClaudeModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  return rawModels.filter((entry) => entry?.value && !entry.disabled).map((entry) => ({
    id: entry.value,
    displayName: entry.displayName,
    resolvedModel: entry.resolvedModel,
    isDefault: entry.value === 'default',
    ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
    effortsKnown: entry.supportsEffort === false || Array.isArray(entry.supportedEffortLevels),
    efforts: entry.supportsEffort === false ? [] : (entry.supportedEffortLevels ?? []),
  }));
}
