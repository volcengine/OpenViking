// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { agentToolEnv } from '../actions/api.mjs';
import { agentCliCommands } from '../agent-clis.mjs';
import { sanitizeAgentChildEnv } from '../process-utils.mjs';

// The environment a coding-agent CLI may see: the daemon's own without its
// secrets and connector settings, the configured CLI binaries first on PATH,
// and, when given, the bot's lark-cli profile and the Core's action socket.
// Also what a worker's one-shot CLI command runs in (worker-executor.mjs).
export function sanitizeRuntimeEnv(environment, profile = '', actions = null, config = {}) {
  return sanitizeAgentChildEnv(environment, {
    profile,
    actions,
    cliBins: agentCliCommands(config).map(({ bin }) => bin),
  });
}

// What a driver's `launch` starts from. lark-cli gets the bot's profile only
// when the Lark connector runs; the action socket is bound to the authority
// token, so the tools of a retired runtime stop working.
export function runtimeChildEnv(config, authorityToken) {
  const profile = config.connectors.includes('lark') ? config.profile : '';
  return sanitizeRuntimeEnv(process.env, profile, agentToolEnv(config, authorityToken), config);
}
