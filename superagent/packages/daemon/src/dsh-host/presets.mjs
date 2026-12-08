// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { fileURLToPath } from 'node:url';
import { codingShell } from '../platform/index.mjs';
import { ROUTER_SHELL_LIMIT_S } from '../router-tool-budget.mjs';

export const ROUTER_TOOLS = ['read', 'read_image', 'write', 'edit', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'skill'];
export const WORKER_TOOLS = [...ROUTER_TOOLS, 'glob', 'grep', 'web_search', 'todo_write',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent'];
const row = (id, config) => ({ id, name: `@deepseek-ai/dsh-${id}`, ...(config ? { config } : {}) });

// Explicit native compositions, rather than subtracting known tools from the
// upstream default. New upstream tools do not silently enter either role.
export function rolePreset(role, { constrained = true } = {}) {
  if (!['router', 'worker'].includes(role)) throw new Error('Unknown DSH role');
  return { id: `ovsa-${role}`, name: `OVSA ${role}`, plugins: [
    row('agent-instructions', { maxBytes: 65536 }), row('time-context'),
    { id: 'shell', name: 'cordis:group', group: true, isolate: { shell: true }, config: [
      role === 'router' && constrained
        ? { id: 'router-shell', name: fileURLToPath(new URL('./router-shell.mjs', import.meta.url)), config: { timeoutMs: ROUTER_SHELL_LIMIT_S * 1000, maxTimeoutMs: ROUTER_SHELL_LIMIT_S * 1000 } }
        : row(codingShell === 'powershell' ? 'pwsh-sandbox' : 'bash-sandbox', { timeoutMs: 5000, maxTimeoutMs: 5000 }),
      row(codingShell === 'powershell' ? 'tool-pwsh' : 'tool-bash'),
    ] },
    row('tool-fs', { write: true, edit: true }),
    row('tool-jobs', { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }),
    row('tool-skill'),
    { id: 'compaction', name: 'cordis:group', group: true,
      isolate: { compaction: true, toolResultPruner: true }, config: [
        row('compaction-basic'), row('command-compact'),
        row('compaction-tool-result-pruner', { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }),
      ] },
    ...(role === 'worker' ? [row('tool-fs-search', { sampleOverCapGlobResults: false }), row('tool-todo', { allowParallelInProgress: true }),
      row('tool-web', { fetch: false, searchTimeoutMs: 60000 }),
      row('tool-subagent-control'), row('tool-subagent', { provider: 'spawn', toolName: 'subagent', agentPreset: 'ovsa-worker', modelSelection: true, modelDiscovery: true })] : []),
  ] };
}
