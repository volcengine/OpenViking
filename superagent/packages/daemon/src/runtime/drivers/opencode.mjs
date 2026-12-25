// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { agentToolServer, toolCallTimeoutMs } from '../../actions/api.mjs';
import { parseOpencodeVersion } from '../../opencode-runtime.mjs';
import { prepareOpencodeConfigHome } from '../../ov-isolation.mjs';
import { runtimeChildEnv } from '../child-env.mjs';
import { createAcpDriver } from './acp.mjs';

// From 1.15.7 on: the oldest OpenCode on which the fold below was measured,
// and the oldest one setup accepts (opencode-runtime.mjs).
function foldsPrompts(version) {
  const parsed = parseOpencodeVersion(version);
  if (!parsed) return false;
  const { major, minor, patch } = parsed;
  return major > 1 || (major === 1 && (minor > 15 || (minor === 15 && patch >= 7)));
}

// `opencode acp` as an ACP dialect (acp.mjs). One ACP session, one native
// transcript, serves every inbound line.
export const opencodeDialect = Object.freeze({
  id: 'opencode',
  // As before the shared engine, so stored sessions keep resuming.
  policyVersion: 'opencode-acp-v1',

  // Measured on OpenCode 1.15.7 and 1.19.6 against a scripted model, and on
  // 1.19.6 with a real one: a session/prompt sent while a turn is running adds
  // its user message to the session at once, the running tool call is left
  // alone, and the loop's next model request carries the message. Both
  // prompts answer when that run is over. One that arrives after the loop has
  // exited starts a run of its own.
  steer: 'fold',

  // The conversation policy is an instruction file and the Core's tools are a
  // per-instance stdio MCP server, both pinned through a daemon-owned
  // OPENCODE_CONFIG, so the owner's opencode.json is never edited.
  launch({ config, dir, authorityToken, systemPrompt }) {
    const instructions = path.join(dir, 'instructions.md');
    fs.writeFileSync(instructions, systemPrompt, { encoding: 'utf8', mode: 0o600 });
    const tools = agentToolServer(config, authorityToken);
    const configPath = path.join(dir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify({
      instructions: [instructions],
      mcp: {
        // OpenCode's local MCP schema takes the argv as one array and applies
        // `timeout` (ms, default 5 s) to every request, tool calls included.
        personal_agent: {
          type: 'local',
          command: [tools.command, ...tools.args],
          enabled: true,
          timeout: toolCallTimeoutMs(config.sendTimeoutMs),
        },
      },
      // OpenCode 1.19.6 allows every tool by default but asks before one
      // touches a path outside the workspace, and nobody is there to answer
      // (acp.mjs declines): a file get_message_media saved under the data
      // folder could not be read. Other runtimes run without such prompts.
      permission: { external_directory: 'allow' },
    }),{ encoding: 'utf8', mode: 0o600 });
    return {
      command: config.opencodeBin,
      args: ['acp', '--cwd', config.workspace],
      env: {
        ...runtimeChildEnv(config, authorityToken),
        OPENCODE_CONFIG: configPath,
        // OpenCode's own OpenViking plugin stays off: its global config folder
        // is a daemon-owned copy without it (ov-isolation.mjs).
        XDG_CONFIG_HOME: prepareOpencodeConfigHome(path.join(dir, 'config-home'), process.env),
      },
    };
  },

  checkAgent(initialized) {
    if (!/opencode/i.test(initialized?.agentInfo?.name ?? '')) throw new Error('unrecognised ACP agent');
    const version = initialized.agentInfo.version ?? '';
    return { version, steer: foldsPrompts(version) };
  },

  // MCP servers and instructions come from OPENCODE_CONFIG instead.
  sessionParams: () => ({ mcpServers: [] }),

  // Selectable models are the session's `model` config option (a session/load
  // may answer without one).
  readModels(result) {
    const option = result?.configOptions?.find((each) => each.id === 'model');
    const current = option?.currentValue ?? '';
    return {
      model: current,
      models: (option?.options ?? []).map(({ value, name }) => ({
        id: value,
        ...(name ? { displayName: name } : {}),
        ...(value === current ? { isDefault: true } : {}),
        // Reasoning is a per-model variant in OpenCode, not an effort.
        effortsKnown: false,
        efforts: [],
      })),
    };
  },

  setModel: (model) => ({ method: 'session/set_config_option', params: { configId: 'model', value: model } }),

  // OpenCode 1.19.6 does send usage, but not a turn's: the `usage` of a
  // prompt's result counts the last model call only, and every prompt of a
  // steered turn repeats it.
  usage: 'none',
});

export const createOpencodeDriver = (options) => createAcpDriver(opencodeDialect, options);
