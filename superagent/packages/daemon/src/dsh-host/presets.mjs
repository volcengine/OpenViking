// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { codingShell } from '../platform/index.mjs';

export const ROUTER_TOOLS = ['read', 'read_image', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'skill'];
export const WORKER_TOOLS = [...ROUTER_TOOLS, 'write', 'edit', 'glob', 'grep', 'web_search', 'todo_write',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent'];
const row = (id, config) => ({ id, name: `@deepseek-ai/dsh-${id}`, ...(config ? { config } : {}) });

// Explicit native compositions, rather than subtracting known tools from the
// upstream default. New upstream tools do not silently enter either role.
export function rolePreset(role) {
  if (!['router', 'worker'].includes(role)) throw new Error('Unknown DSH role');
  return { id: `ovsa-${role}`, name: `OVSA ${role}`, plugins: [
    row('agent-instructions', { maxBytes: 65536 }), row('time-context'),
    { id: 'shell', name: 'cordis:group', group: true, isolate: { shell: true }, config: [
      { ...row(codingShell === 'powershell' ? 'pwsh-sandbox' : 'bash-sandbox', { timeoutMs: 5000, maxTimeoutMs: 5000 }) },
      row(codingShell === 'powershell' ? 'tool-pwsh' : 'tool-bash'),
    ] },
    row('tool-fs', { write: role === 'worker', edit: role === 'worker' }),
    row('tool-jobs', { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }),
    row('tool-skill'),
    { id: 'compaction', name: 'cordis:group', group: true,
      isolate: { compaction: true, toolResultPruner: true }, config: [
        row('compaction-basic'), row('command-compact'),
        row('compaction-tool-result-pruner', { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }),
      ] },
    ...(role === 'worker' ? [row('tool-agent-team'), row('tool-fs-search', { sampleOverCapGlobResults: false }), row('tool-todo', { allowParallelInProgress: true }),
      row('tool-web', { fetch: false, searchTimeoutMs: 60000 }),
      row('tool-subagent-control'), row('tool-subagent', { provider: 'spawn', toolName: 'subagent', agentPreset: 'ovsa-worker', modelSelection: true, modelDiscovery: true })] : []),
  ] };
}
