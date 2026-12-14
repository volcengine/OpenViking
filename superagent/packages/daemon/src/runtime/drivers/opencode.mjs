// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { agentToolServer, toolCallTimeoutMs } from '../../actions/api.mjs';
import { assertSupportedOpencodeVersion, parseOpencodeVersion } from '../../opencode-runtime.mjs';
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
  // per-instance stdio MCP server, both pinned through a daemon-owned config,
  // so the owner's opencode.json is never edited.
  //
  // 2.x moved that config behind a directory and refuses `--cwd`: the
  // workspace reaches the session through session/new either way. Measured on
  // 2.5.1: `opencode acp --cwd <dir>` prints its help and exits, while
  // OPENCODE_CONFIG_DIR holding a merged opencode.json answers initialize and
  // session/new and keeps the owner's providers.
  async preflight({ config, probe, state }) {
    const { stdout } = await probe(config.opencodeBin, ['--version'], process.env);
    state.major = assertSupportedOpencodeVersion(stdout).major;
  },

  launch({ config, dir, authorityToken, systemPrompt, state = {} }) {
    const instructions = path.join(dir, 'instructions.md');
    fs.writeFileSync(instructions, systemPrompt, { encoding: 'utf8', mode: 0o600 });
    const tools = agentToolServer(config, authorityToken);
    const settings = {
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
    };
    const configHome = prepareOpencodeConfigHome(path.join(dir, 'config-home'), process.env);
    if (state.major >= 2) {
      // One directory, read as the whole config: the copy prepared above (the
      // owner's, without OpenCode's OpenViking plugin) with ours merged in, so
      // the owner's providers and other MCP servers load as they do in their
      // terminal.
      const configDir = path.join(configHome, 'opencode');
      const configPath = path.join(configDir, 'opencode.json');
      let owner = {};
      try { owner = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { owner = {}; }
      fs.writeFileSync(configPath, JSON.stringify({
        ...owner,
        ...settings,
        mcp: { ...(owner.mcp ?? {}), ...settings.mcp },
      }), { encoding: 'utf8', mode: 0o600 });
      return {
        command: config.opencodeBin,
        args: ['acp'],
        env: {
          ...runtimeChildEnv(config, authorityToken),
          OPENCODE_CONFIG_DIR: configDir,
          XDG_CONFIG_HOME: configHome,
        },
      };
    }
    const configPath = path.join(dir, 'opencode.json');
    fs.writeFileSync(configPath, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 });
    return {
      command: config.opencodeBin,
      args: ['acp', '--cwd', config.workspace],
      env: {
        ...runtimeChildEnv(config, authorityToken),
        OPENCODE_CONFIG: configPath,
        // OpenCode's own OpenViking plugin stays off: its global config folder
        // is a daemon-owned copy without it (ov-isolation.mjs).
        XDG_CONFIG_HOME: configHome,
      },
    };
  },

  checkAgent(initialized) {
    if (!/opencode/i.test(initialized?.agentInfo?.name ?? '')) throw new Error('unrecognised ACP agent');
    const version = initialized.agentInfo.version ?? '';
    // 2.x refuses a second session/prompt while a turn runs ("Session already
    // has an active ACP prompt") and reads its steer through a private
    // `_session/steering` request instead (measured on 2.5.1). Until that
    // request is wired here, input written into a live turn waits for the next
    // one (the engine's queue-next-turn) instead of being turned away.
    const major = parseOpencodeVersion(version)?.major ?? 1;
    return { version, steer: foldsPrompts(version) && major < 2 };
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
