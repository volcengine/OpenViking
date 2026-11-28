// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// What the daemon adapter and setup's probe both need to know about GitHub
// Copilot CLI's headless server, kept apart from the adapter so that the probe
// does not load it.

export const COPILOT_NOT_LOGGED_IN = 'COPILOT_NOT_LOGGED_IN';

// `copilot --headless --stdio` is the JSON-RPC server the Copilot SDK drives:
// LSP-style Content-Length framing on stdio. Its protocol number comes back
// from `ping`. The calls this adapter makes exist in protocol 3 (the SDK's own
// minimum) and were measured on protocol 4 (CLI 1.0.117).
export const COPILOT_HEADLESS_ARGS = Object.freeze(['--headless', '--stdio', '--no-auto-update']);
export const COPILOT_MIN_PROTOCOL = 3;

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
 * Map `session.model.list` / `models.list` entries into SuperAgent's model
 * catalog. A model that takes a reasoning effort lists the levels in
 * `supportedReasoningEfforts`; the field is absent on the others, and on
 * models a provider configuration added, so absent means unknown.
 */
export function parseCopilotModels(rawModels, currentModel = '') {
  if (!Array.isArray(rawModels)) return [];
  const entries = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    if (item.policy?.state === 'disabled' && id !== currentModel) continue;
    const known = Array.isArray(item.supportedReasoningEfforts);
    const efforts = known ? item.supportedReasoningEfforts.map(String).filter(Boolean) : [];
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
