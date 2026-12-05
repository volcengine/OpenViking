// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { agentToolServer } from '../../actions/api.mjs';
import { AGENT_TERMINATED, agyCanSteer, agyHandshakeProblem } from '../../agy-runtime.mjs';
import { agyWorkspaceOpenVikingPieces, prepareAgyGeminiDir } from '../../ov-isolation.mjs';
import { turnFailure } from '../../runtime-input.mjs';
import { runtimeChildEnv } from '../child-env.mjs';
import { createAcpDriver } from './acp.mjs';

// `agy acp` (Antigravity CLI) as an ACP dialect (acp.mjs). Measured on agy
// 1.5.21 unless noted:
// - Launch and policy travel in ACP: the Core's MCP server and the appended
//   system prompt go in session/new and again in session/load.
// - session/load of an unknown id fails with -32002; agy 1.5.3 answers
//   success instead, and replays nothing. Both are a lost transcript once
//   anything was acknowledged (the engine's resume fallback).
// - "Authentication required" (measured on 1.5.3) is an account problem,
//   never a lost transcript.
// - A session/prompt sent while a cancel settles is refused with -32603.
export const agyDialect = Object.freeze({
  id: 'agy',
  // As before the shared engine, so stored sessions keep resuming.
  policyVersion: 'agy-acp-v1',

  // A session/prompt sent during a live turn takes the turn over: the older
  // prompt answers end_turn within milliseconds, running tools keep running,
  // and the newer one answers when the turn really ends, its answer covering
  // both. The model reads the new input at its next step.
  steer: 'handover',

  // The config home is under the process's own directory, so it is rebuilt
  // on every launch; the owner's token and sessions stay reachable through
  // its links (ov-isolation.mjs). OpenViking pieces in the workspace are
  // agy's to load and cannot be kept out: the owner is told.
  launch({ config, logger, dir, authorityToken }) {
    const geminiDir = prepareAgyGeminiDir(path.join(dir, 'config-home'), process.env);
    const pieces = agyWorkspaceOpenVikingPieces(config.workspace);
    if (pieces.length > 0) logger.warn('agy_workspace_openviking_pieces', { pieces });
    return {
      command: config.agyBin,
      // Unattended like Claude's bypass; the driver still declines any
      // session/request_permission that arrives anyway.
      args: ['acp', '--dangerously-skip-permissions', `--gemini-dir=${geminiDir}`],
      env: runtimeChildEnv(config, authorityToken),
    };
  },

  // An older agy still runs; it only takes mid-turn input as the next turn.
  checkAgent(initialized) {
    const problem = agyHandshakeProblem(initialized);
    if (problem) throw new Error(problem);
    const version = initialized.agentInfo.version ?? '';
    return { version, steer: agyCanSteer(version) };
  },

  sessionParams({ config, authorityToken, systemPrompt }) {
    const tools = agentToolServer(config, authorityToken);
    return {
      mcpServers: [{ name: 'personal_agent', command: tools.command, args: tools.args, env: [] }],
      _meta: { antigravity: { systemPrompt: { append: systemPrompt } } },
    };
  },

  // The same ids `agy models` and --model use, with the effort in the suffix.
  readModels(result) {
    const current = result?.models?.currentModelId ?? '';
    return {
      model: current,
      models: (result?.models?.availableModels ?? []).map(({ modelId, name }) => ({
        id: modelId,
        ...(name ? { displayName: name } : {}),
        ...(modelId === current ? { isDefault: true } : {}),
        effortsKnown: false,
        efforts: [],
      })),
    };
  },

  setModel: (model) => ({ method: 'session/set_model', params: { modelId: model } }),

  // A prompt's result counts the model calls it covered, so a steered turn's
  // output is the sum over its prompts.
  usage: 'reported',

  // A Gemini API key in the environment is a sign-in of its own: agy offers
  // the `gemini-api-key` method for it, but over ACP it does not pick it by
  // itself (session/new answers "Authentication required" with no OAuth login
  // and no modelProvider in settings). GOOGLE_GEMINI_BASE_URL then points
  // its model requests elsewhere (measured on 1.5.21).
  authMethod(initialized) {
    if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) return null;
    const offered = (initialized?.authMethods ?? []).map((method) => method?.id);
    return offered.includes('gemini-api-key') ? 'gemini-api-key' : null;
  },

  normalizeError(error) {
    if (!/authentication required/i.test(error.message)) return error;
    return Object.assign(new Error('agy is not logged in: run agy and sign in, or agy acp --login'), { kind: 'auth' });
  },

  // A failed agent loop reaches ACP only as a closing line of text and a
  // normal end_turn: AGENT_TERMINATED, whose cause is in agy's own acp-server
  // log, or, for a failed model request, agy's executor error with the HTTP
  // status and the provider's status name, which become the turn's failure.
  turnEndError(closingText) {
    const text = closingText.trimEnd();
    const failed = agyModelFailure(text);
    if (failed) return Object.assign(new Error(`agy model request failed: ${failed.line}`), { failure: failed.failure });
    return text.endsWith(AGENT_TERMINATED)
      ? new Error('agy agent execution terminated due to error; see its acp-server log')
      : null;
  },
});

// agy's last line when a model request failed for good, after its own retries:
// `⚠ agent executor error: generating and executing: Error 429, Message: …,
// Status: RESOURCE_EXHAUSTED, Details: []` (1.5.21). Null for any other text.
export function agyModelFailure(text) {
  const line = String(text ?? '').split('\n').map((item) => item.trim()).filter(Boolean).at(-1) ?? '';
  const match = /^⚠ agent executor error:.*\bError (\d{3}),(?:.*\bStatus: ([A-Z_]+))?/.exec(line);
  if (!match) return null;
  const failure = turnFailure({ status: match[1], code: match[2] });
  return failure ? { line: line.slice(0, 300), failure } : null;
}

export const createAgyDriver = (options) => createAcpDriver(agyDialect, options);
