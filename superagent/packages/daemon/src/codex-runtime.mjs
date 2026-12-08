// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { agentCliCommands } from './agent-clis.mjs';
import { safeError as safe } from './logger.mjs';
import { sanitizeAgentChildEnv } from './process-utils.mjs';
import { turnFailure } from './runtime-input.mjs';

// What the daemon's Codex and TraeX drivers, a worker's one-shot `codex exec`
// and the DSH turn reader all need to know about the Codex app-server, kept
// apart from the driver so that they do not load it.

export function sanitizeCodexEnv(environment, profile = '', actions = null, config = {}) {
  const env = sanitizeAgentChildEnv(environment, {
    profile,
    actions,
    cliBins: agentCliCommands(config).map(({ bin }) => bin),
  });
  // OpenViking's Codex/TraeCode plugin treats an app-server without a terminal
  // as a desktop client and asks the model to append its recall report to the final answer.
  // In OpenViking SuperAgent, the model's final answer is the payload of an external message, so
  // that UI-only footer would leak into chat. Keep recall enabled, but suppress
  // the report for this unattended transport.
  env.OPENVIKING_USAGE_VIEW = 'off';
  return env;
}

// TraeCode installs the same OpenViking plugin and uses the same headless
// app-server transport as Codex, so it needs the same presentation guard.
export function sanitizeTraexEnv(environment, profile = '', actions = null, config = {}) {
  return sanitizeCodexEnv(environment, profile, actions, config);
}

// The app-server names what a turn died on next to its message
// (`codexErrorInfo`): a kind, and for the kinds that are an HTTP exchange the
// status the provider answered with.
export function turnErrorFailure(error) {
  const info = error?.codexErrorInfo;
  if (typeof info === 'string') return turnFailure({ code: info });
  if (!info || typeof info !== 'object') return null;
  const [code, detail] = Object.entries(info)[0] ?? [];
  return turnFailure({ code, status: detail?.httpStatusCode });
}

// turn/completed carries error as an object whose .message is often a JSON blob
// wrapping the upstream API error; unwrap to the innermost human-readable message.
export function turnErrorText(error) {
  if (error === null || error === undefined) return '';
  const raw = typeof error === 'string'
    ? error
    : typeof error.message === 'string' ? error.message : JSON.stringify(error);
  try {
    const parsed = JSON.parse(raw);
    const inner = parsed?.error?.message ?? parsed?.message;
    if (typeof inner === 'string' && inner.trim()) return safe(inner);
  } catch { /* not JSON: use as-is */ }
  return safe(raw);
}

/**
 * Map the `data` of a `model/list` reply to the runtime's model list
 * (`listModels()` entries): the visible models, each with the reasoning
 * efforts it offers.
 */
export function parseAppServerModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  return rawModels
    .filter((model) => model && !model.hidden && typeof model.id === 'string')
    .map((model) => ({
      id: model.id,
      ...(model.model ? { resolvedModel: model.model } : {}),
      ...(model.displayName ? { displayName: model.displayName } : {}),
      ...(model.isDefault ? { isDefault: true } : {}),
      ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
      effortsKnown: Array.isArray(model.supportedReasoningEfforts),
      efforts: (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [])
        .map((effort) => (typeof effort === 'string' ? effort : effort?.reasoningEffort))
        .filter((effort) => typeof effort === 'string' && effort),
    }));
}
