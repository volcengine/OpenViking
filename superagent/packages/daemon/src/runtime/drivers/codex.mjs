// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { sanitizeCodexEnv } from '../../codex-runtime.mjs';
import { codexConfigFile } from '../../ov-isolation.mjs';
import { createAppServerDriver } from './app-server.mjs';

// `codex app-server` as an app-server dialect (app-server.mjs).
export const codexDialect = Object.freeze({
  id: 'codex',
  // As before the shared engine, so stored threads keep resuming.
  policyVersion: 'steer-v2',
  bin: 'codexBin',
  configArgs: Object.freeze([
    // Fast mode is a Codex service tier. Pin both the tier and its stable
    // feature gate for this daemon-owned app-server process.
    '-c', 'service_tier="fast"',
    '-c', 'features.fast_mode=true',
    // The user's interactive ~/.codex config drags desktop-only machinery into
    // every turn: plugin marketplaces, <recommended_plugins> prompt injections,
    // plugin-suggestion tools, and multi-agent framing. None of it serves a
    // chat-reply agent, and it measurably costs prefill size plus whole model
    // round-trips (~2x wall time on short replies). Skills (~/.agents) and the
    // personal_agent MCP server configured at launch are unaffected.
    '-c', 'features.plugins=false',
    '-c', 'features.tool_suggest=false',
    '-c', 'features.apps=false',
  ]),
  configFile: codexConfigFile,
  sanitizeEnv: sanitizeCodexEnv,
});

export const createCodexDriver = (options) => createAppServerDriver(codexDialect, options);
