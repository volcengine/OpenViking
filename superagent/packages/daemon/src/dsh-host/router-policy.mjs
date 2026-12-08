// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import { requestAction } from '../actions/client.mjs';
import { isRouterWorkTool, ROUTER_SHELL_LIMIT_S } from '../router-tool-budget.mjs';

const aliases = { ralph: 'write', create_worktree: 'write', working_directory: 'write', team_task_create: 'write', team_task_update: 'write', team_task_get: 'read', team_task_list: 'read', wait_agent: 'read', pwsh: 'powershell', read_image: 'view_image', web_search: 'websearch', job_output: 'read', job_list: 'ls' };
export function budgetTool(name) { return name.startsWith('mcp__') && !name.startsWith('mcp__personal_agent__') ? 'read' : aliases[name] ?? name; }
export function waitingCommand(command) {
  return /(^|[\s;&|(`])(?:sleep|Start-Sleep|Wait-(?:Event|Process|Job|Debugger))\b/i.test(String(command ?? ''));
}
export function routerShellSpec(spec) {
  const cap = ROUTER_SHELL_LIMIT_S * 1000;
  return { ...spec, timeoutMs: Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? Math.min(spec.timeoutMs, cap) : cap, onExpiry: 'kill' };
}

// Per-agent decisions, but the existing Core owns the budget and turn reset.
// Never retry an ambiguous admission request: it may already have consumed a slot.
export function installRouterPolicy(ctx, endpoint, { signal, check = async (tool, execution) => {
  const response = await requestAction(endpoint, 'POST', '/v1/router-tool-check', { tool },
    { signal: AbortSignal.any([signal, execution.signal, AbortSignal.timeout(5000)]) });
  if (!response.ok || !response.result || (response.result.reason !== null && typeof response.result.reason !== 'string')) {
    throw new Error('Invalid budget response');
  }
  return response.result.reason;
} }) {
  const decisions = new Map();
  ctx.on('tools/pre-execute', async (execution, next) => {
    const tool = budgetTool(execution.name);
    if (!isRouterWorkTool(tool)) return next();
    if (!decisions.has(execution.token)) decisions.set(execution.token, (async () => {
      try {
        const reason = await check(tool, execution);
        if (reason) return reason;
        if (execution.name === 'wait_agent') return 'Hand work that waits to a task (task_create).';
        if (['bash', 'pwsh'].includes(execution.name) && waitingCommand(execution.arguments?.command)) {
          return 'Your own shell may not sleep or wait; hand work that waits to a task (task_create).';
        }
        return null;
      } catch { return 'The router tool budget could not be checked. Use task_create; do not retry your own work tools in this turn.'; }
    })());
    const reason = await decisions.get(execution.token);
    decisions.set(execution.token, reason);
    return reason ? { kind: 'deny', reason } : next();
  });
  ctx.tools.guard(execution => {
    if (!isRouterWorkTool(budgetTool(execution.name))) return undefined;
    const decision = decisions.get(execution.token);
    return decision === null ? undefined : typeof decision === 'string' ? decision : 'Router tool admission is missing.';
  });
  ctx.on('tools/result', execution => { decisions.delete(execution.token); });
}
