// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { WINDOWS_CODEX_APP, codexAppCommand, codexAppReplacement } from '../../platform/codex-app.mjs';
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
    // The owner's own plugins, MCP servers and app connectors load as they do
    // in the terminal (Computer Use is a plugin); only OpenViking's stay out
    // (ov-isolation.mjs). The tools that offer to install more plugins go:
    // nobody is here to accept.
    '-c', 'features.tool_suggest=false',
  ]),
  configFile: codexConfigFile,
  sanitizeEnv: sanitizeCodexEnv,
});

export function createCodexDriver(options) {
  const driver = createAppServerDriver(codexDialect, options);
  if (options.config.codexBin === WINDOWS_CODEX_APP) {
    driver.replacement = codexAppReplacement;
    driver.resolveCommand = () => codexAppCommand({ force: true });
  }
  return driver;
}
