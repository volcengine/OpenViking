// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshInvocation } from '../../../managed-dsh.cjs';

import fs from 'node:fs';
import path from 'node:path';
import { agentToolEnv, agentToolServer } from './actions/api.mjs';
import { agentCliCommands } from './agent-clis.mjs';
import { dshHostHome, dshSkillDirectories } from './dsh-config.mjs';
import { buildDshPatch, dshProfilePatchPath, parseDshModel, sanitizeDshEnv } from './dsh-runtime.mjs';
import { turnFailure } from './runtime-input.mjs';

// The native one-shot CLI already owns run completion, JSON output, persistence
// and resume. WorkerExecutor owns process lifetime and stop, like its other CLIs.
export function dshWorkerCommand({ config, task, prompt, authority, model, effort, policy, scratch }) {
  const homeDir = dshHostHome(process.env);
  const home = { dataDir: config.dataDir, dshHomeMode: config.dshHomeMode, homeDir };
  const env = sanitizeDshEnv(process.env, {
    ...home, actions: agentToolEnv(config, authority),
    profile: config.connectors?.includes('lark') ? config.profile : '',
    cliBins: agentCliCommands(config).map(({ bin }) => bin),
  });
  // Use the shipped headless profile and read model routes from the SDK's
  // settings document. Only ovsa dsh model writes that document. The same
  // instance home supplies credentials and session storage to both profiles.
  const patch = buildDshPatch({
    policy, role: 'worker', surface: 'headless', bridgePath: null,
    mcp: agentToolServer(config, authority), includeDefaultSkillRoots: false,
    skillDirs: dshSkillDirectories({ workspace: task.workdir, dataDir: config.dataDir,
      mode: config.dshHomeMode, homeDir, selected: config.dshSkillRoots }),
  });
  patch.push({ id: 'agent-default-model', config: {
    ...parseDshModel(model), ...(effort ? { reasoningEffort: effort } : {}),
  } });
  // The stock headless bundle disables interactive credential lookup. Reuse
  // the instance's credential service without copying keys into the patch.
  for (const id of ['credentials', 'authorization', 'deepseek-account']) patch.push({ id, disabled: false });
  const patchPath = path.join(scratch, 'patch.yml');
  fs.writeFileSync(patchPath, `${JSON.stringify(patch, null, 2)}\n`, { mode: 0o600 });
  const routes = dshProfilePatchPath(home);
  return {
    ...dshInvocation(config.dshBin || 'dsh', ['--profile', 'headless', ...(fs.existsSync(routes) ? ['--patch', routes] : []),
      '--patch', patchPath, '--json', '--permission-mode', 'danger-full-access', '--approval-policy', 'never',
      ...(task.native_session ? ['--session-id', task.native_session] : []), prompt]),
    env,
  };
}

export function dshWorkerReader() {
  const state = { text: '', error: null, nativeSession: null,
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 } };
  let final = false;
  let failure = null;
  return {
    state,
    get failure() { return failure; },
    get incompleteError() { return final ? null : 'dsh exited without a final event'; },
    line(event) {
      if (event.type === 'session') state.nativeSession = event.sessionId;
      if (event.type === 'status' && event.phase === 'step_end' && event.usage) {
        state.usage.inputTokens += (event.usage.inputTokens || 0) + (event.usage.cacheReadTokens || 0);
        state.usage.cachedInputTokens += event.usage.cacheReadTokens || 0;
        state.usage.outputTokens += event.usage.outputTokens || 0;
        state.usage.reasoningTokens += event.usage.reasoningTokens || 0;
      }
      if (event.type === 'error') state.error = event.message || 'dsh failed';
      if (event.type !== 'final') return;
      final = true;
      state.text = event.text || '';
      state.nativeSession = event.sessionId || state.nativeSession;
      if (event.reason?.kind !== 'completed') {
        state.error = event.reason?.error?.message || `dsh turn ended: ${event.reason?.kind || 'missing terminal event'}`;
        failure = turnFailure({ status: event.reason?.error?.status, code: event.reason?.error?.code });
      }
    },
  };
}
