// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import type { ListenOptions, PresetRole } from './types.ts';

export const ROUTER_TOOLS = ['read', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'skill'];
export const WORKER_TOOLS = [...ROUTER_TOOLS, 'write', 'edit', 'web_search', 'todo_write',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent'];

// How long a router's job_output may hold its turn. A worker's keeps DSH's own bounds.
const ROUTER_JOB_WAIT_MS = 5_000;

export const presetId = (role: PresetRole) => `ovsa-${role}`;

const row = (id: string, config?: object) => ({ id, name: `@deepseek-ai/dsh-${id}`, ...(config ? { config } : {}) });

// Explicit native compositions, rather than subtracting known tools from the
// upstream default. New upstream tools do not silently enter either role.
//
// A shell command that outlives its timeout is not stopped: DSH moves it to a
// background job, which job_output reads and disposing the session ends.
export function rolePreset(role: PresetRole, { shell, shellLimits }: Pick<ListenOptions, 'shell' | 'shellLimits'>) {
  const worker = role === 'worker';
  const powershell = shell === 'powershell';
  const timeouts = worker
    ? { timeoutMs: shellLimits.workerDefaultMs, maxTimeoutMs: shellLimits.workerMaxMs }
    : { timeoutMs: shellLimits.routerMs, maxTimeoutMs: shellLimits.routerMs };
  return { id: presetId(role), name: `OVSA ${role}`, plugins: [
    row('agent-instructions', { maxBytes: 65536 }), row('time-context'),
    { id: 'shell', name: 'cordis:group', group: true, isolate: { shell: true }, config: [
      row(powershell ? 'pwsh-sandbox' : 'bash-sandbox', timeouts),
      row(powershell ? 'tool-pwsh' : 'tool-bash'),
    ] },
    row('tool-fs', { write: worker, edit: worker }),
    row('tool-fs-search', { sampleOverCapGlobResults: false }),
    row('tool-jobs', worker ? undefined : { waitTimeoutMs: ROUTER_JOB_WAIT_MS, maxWaitTimeoutMs: ROUTER_JOB_WAIT_MS }),
    row('tool-skill'),
    { id: 'compaction', name: 'cordis:group', group: true,
      isolate: { compaction: true, toolResultPruner: true }, config: [
        row('compaction-basic'), row('command-compact'),
        row('compaction-tool-result-pruner', { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }),
      ] },
    ...(worker ? [row('tool-todo', { allowParallelInProgress: true }),
      row('tool-web', { fetch: false, searchTimeoutMs: 60000 }),
      row('tool-subagent-control'),
      row('tool-subagent', { provider: 'spawn', toolName: 'subagent', agentPreset: presetId('worker'), modelSelection: true, modelDiscovery: true })] : []),
  ] };
}
