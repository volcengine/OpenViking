// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What the daemon's Copilot driver and setup's probe both need to know about
// GitHub Copilot CLI's headless server, kept apart from the driver so that the
// probe does not load it.

export const COPILOT_NOT_LOGGED_IN = 'COPILOT_NOT_LOGGED_IN';

// `copilot --headless --stdio` is the JSON-RPC server the Copilot SDK drives:
// LSP-style Content-Length framing on stdio. Its protocol number comes back
// from `ping`. The calls the driver makes exist in protocol 3 (the SDK's own
// minimum) and were measured on protocol 4 (CLI 1.0.117). The probe launches
// exactly what the daemon does, so a CLI that refuses one of these switches
// fails setup rather than the first turn. Copilot's built-in MCP servers and
// the custom instructions it would find on its own are switched off, so the
// Core's tools and the conversation policy are what the agent gets (not yet
// confirmed on a signed-in account).
export const COPILOT_HEADLESS_ARGS = Object.freeze([
  '--headless', '--stdio', '--no-auto-update', '--disable-builtin-mcps', '--no-custom-instructions', '--disable-client-telemetry',
]);
export const COPILOT_MIN_PROTOCOL = 3;

// The environment a Copilot child gets on top of the sanitized one: the home
// prepareCopilotHome made, no login shell run to read the owner's environment,
// and no update or telemetry traffic of its own.
export const copilotEnv = (home) => ({
  COPILOT_HOME: home,
  COPILOT_DISABLE_LOGIN_SHELL_ENV: '1',
  COPILOT_AUTO_UPDATE: 'false',
  COPILOT_TELEMETRY_DISABLED: 'true',
});

function notLoggedIn() {
  const error = new Error('copilot is not logged in: run copilot login first');
  error.code = COPILOT_NOT_LOGGED_IN;
  return error;
}

/**
 * Check a `ping` reply from the headless server.
 * @param {unknown} result - the ping result.
 * @returns {string} empty string when this adapter can drive the server, or why not.
 */
export function copilotServerProblem(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return 'Copilot headless server did not answer ping';
  }
  const version = result.protocolVersion;
  if (!Number.isInteger(version)) {
    return 'Copilot headless server reported no protocol version; update GitHub Copilot CLI';
  }
  if (version < COPILOT_MIN_PROTOCOL) {
    return `Copilot headless protocol ${version} is older than ${COPILOT_MIN_PROTOCOL}; update GitHub Copilot CLI`;
  }
  return '';
}

/**
 * Check an `auth.getStatus` reply.
 * @param {unknown} result - the auth.getStatus result.
 * @returns {Error|null} a COPILOT_NOT_LOGGED_IN error, or null when signed in.
 */
export function copilotLoginProblem(result) {
  return result?.isAuthenticated === true ? null : notLoggedIn();
}

/**
 * Map `session.model.list` / `models.list` entries to the runtime's model
 * list (`listModels()` entries). The SDK documents the levels as
 * `supportedReasoningEfforts` (with `defaultReasoningEffort`); the session's
 * list, traced signed in on CLI 1.0.119, gives them only as
 * `capabilities.supports.reasoning_effort`, and a model whose `supports`
 * leaves that out (claude-haiku-4.5) takes none. An entry with no `supports`
 * at all (`auto`, whose model is picked per request) says nothing: unknown.
 */
export function parseCopilotModels(rawModels, currentModel = '') {
  if (!Array.isArray(rawModels)) return [];
  const entries = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    if (item.policy?.state === 'disabled' && id !== currentModel) continue;
    const supports = item.capabilities?.supports;
    const levels = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts
      : supports ? supports.reasoning_effort ?? [] : null;
    const known = Array.isArray(levels);
    const efforts = known ? levels.map(String).filter(Boolean) : [];
    const defaultEffort = typeof item.defaultReasoningEffort === 'string' ? item.defaultReasoningEffort : '';
    entries.push({
      id,
      ...(typeof item.name === 'string' && item.name ? { displayName: item.name } : {}),
      ...(id === currentModel ? { isDefault: true } : {}),
      effortsKnown: known,
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return entries;
}

/**
 * Give Copilot's failures the codes the coordinator classifies by: a JSON-RPC
 * error, or the data of a `session.error` event (`errorType`, `message`).
 */
export function normalizeCopilotError(error) {
  if (!error || typeof error !== 'object') return error;
  const message = String(error.message ?? '');
  if (error.errorType === 'authentication'
    || /authentication required|not authenticated|not (?:logged|signed) in|please log in|sign in|unauthorized/i.test(message)) {
    return notLoggedIn();
  }
  if (/does not support reasoning|unsupported.*effort|invalid.*reasoning.?effort|reasoning.?effort.*(?:not supported|invalid)/i.test(message)) {
    error.code = 'UNSUPPORTED_REASONING_EFFORT';
    return error;
  }
  if (/\b(?:unknown|invalid|unsupported|unavailable)\s+model\b|\bmodel\b[^\n]{0,120}\bnot\s+(?:found|available|supported|registered)\b/i.test(message)) {
    error.code = 'MODEL_UNAVAILABLE';
  }
  return error;
}
