// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actionEndpoint, callTool, listTools } from './actions/client.mjs';
import { isCompactTools } from './actions/tools.mjs';
import { PI_MCP_STATUS } from './pi-runtime.mjs';
import { askSealer } from './seal-hook.mjs';
import { isCoreTool } from './secret-sealing.mjs';
import { withheld } from '@openviking/agent-hook-lib/seal-core.mjs';
import { RouterToolBudget } from './router-tool-budget.mjs';

// Loaded explicitly only by the daemon's Pi process. Nothing is written to
// ~/.pi or the workspace, and no tools are reimplemented in this extension.
// Pi's own tools that do work, as against the Core tools a router routes with.
// A worker's working directory as its system prompt names it: the same for
// every task, so that one task's session copied into another keeps its prefix.
export const WORKER_CWD = 'the task directory your brief names ("Your directory: …"); your shell and file tools start there';

export default function personalAgentMcp(pi) {
  const config = JSON.parse(process.env.PERSONAL_AGENT_MCP_CONFIG);
  pi.registerMcpServer('personal_agent', { ...config, exposure: 'direct' });

  let stopped = false;
  pi.on('session_shutdown', () => { stopped = true; });

  // A router (workers scheduler) hands longer work to tasks: its own shell
  // commands are capped and may not sleep, and each run gets a few calls of
  // its own work tools; past them, the work belongs to a task. A capped
  // command alone does not stop many short ones in a row. Pi exposes either the
  // bash tool or the powershell tool, so both obey the same rules.
  const shellLimit = Number(process.env.PERSONAL_AGENT_SHELL_LIMIT_S);
  const workBudget = Number(process.env.PERSONAL_AGENT_WORK_TOOL_BUDGET);
  const budget = new RouterToolBudget(workBudget);
  const shellTool = (name) => name === 'bash' || name === 'powershell';
  if (shellLimit > 0) {
    pi.on('agent_start', () => { budget.reset(); });
    pi.on('tool_call', (event) => {
      const reason = budget.check(event.toolName);
      if (reason) return { block: true, reason };
      if (!shellTool(event.toolName) || !event.input) return undefined;
      if (/(^|[\s;&|(`])(?:sleep|Start-Sleep|Wait-(?:Event|Process|Job|Debugger))\b/i.test(String(event.input.command ?? ''))) {
        const createCall = isCompactTools() ? 'task(action="create")' : 'task_create';
        return { block: true, reason: `Your own shell may not sleep or wait; hand work that waits to a task (${createCall}).` };
      }
      const timeout = Number(event.input.timeout);
      event.input.timeout = timeout > 0 ? Math.min(timeout, shellLimit) : shellLimit;
      return undefined;
    });
  }
  // A session that does the work itself (a worker, or a router that hands
  // nothing off) may run long commands, but one that never ends must not hold
  // it: Pi's shell tools have no default timeout. A command without one gets the
  // default; one that asks for more than the most gets the most. Neither cuts
  // short a timeout the model chose within it, nor refuses sleep.
  const shellDefault = Number(process.env.PERSONAL_AGENT_SHELL_DEFAULT_S);
  const shellMax = Number(process.env.PERSONAL_AGENT_SHELL_MAX_S);
  if (!(shellLimit > 0) && shellDefault > 0) {
    pi.on('tool_call', (event) => {
      if (!shellTool(event.toolName) || !event.input) return undefined;
      const timeout = Number(event.input.timeout);
      const chosen = timeout > 0 ? timeout : shellDefault;
      event.input.timeout = shellMax > 0 ? Math.min(chosen, shellMax) : chosen;
      return undefined;
    });
  }
  // Sealing (secret-sealing.mjs): values into what Pi's own tools run with,
  // references into what the model reads. Pi runs the tool with this very
  // `input`, and its transcript keeps what the model wrote.
  if (process.env.PERSONAL_AGENT_SEAL_SECRETS === '1') {
    const ask = (body) => askSealer(body, actionEndpoint('hook'));
    pi.on('tool_call', async (event) => {
      if (isCoreTool(event.toolName) || !event.input || !JSON.stringify(event.input).includes('{{ov_privacy:')) return undefined;
      try {
        const answer = await ask({ op: 'unseal', tool: event.toolName, value: event.input });
        if (answer.deny) return { block: true, reason: answer.deny };
        if (answer.replaced) Object.assign(event.input, answer.value);
        return undefined;
      } catch {
        return { block: true, reason: 'The secret values could not be put in place of the references. The tool did not run. Try again later.' };
      }
    });
    pi.on('tool_result', async (event) => {
      if (isCoreTool(event.toolName)) return undefined;
      const content = Array.isArray(event.content) ? event.content : [];
      const value = {
        texts: content.map((part) => (part?.type === 'text' ? part.text : null)),
        details: event.details ?? null, structured: event.structuredContent ?? null,
      };
      let answer;
      try { answer = await ask({ op: 'seal', tool: event.toolName, value }); } catch { answer = { withheld: withheld('the daemon did not answer') }; }
      if (answer.withheld) return { content: [{ type: 'text', text: answer.withheld }], details: {}, isError: true };
      if (JSON.stringify(answer.value) === JSON.stringify(value)) return undefined;
      return {
        content: content.map((part, index) => (part?.type === 'text' ? { ...part, text: answer.value.texts[index] } : part)),
        ...(event.details == null ? {} : { details: answer.value.details }),
        // Replaced content drops it unless it comes back too.
        ...(event.structuredContent === undefined ? {} : { structuredContent: answer.value.structured }),
      };
    });
  }
  // A worker (workers scheduler) gets what is routed to its task while it
  // works, as the router gets its inputs: after each model step and before
  // its run settles, new task inputs join the session as one message and the
  // run goes on, so a follow-up never waits for the turn to end.
  if (process.env.PERSONAL_AGENT_TASK_INPUTS === '1') {
    const pull = async () => {
      if (stopped) return undefined;
      let result;
      try { result = await callTool(actionEndpoint('mcp'), 'task_check', {}); } catch { return undefined; }
      if (!result?.data?.count) return undefined;
      return {
        entries: [{ type: 'custom_message', customType: 'task_input', display: true,
          content: `[task input] ${result.text}\nHandle what changes or answers your task; hand back with task_handback what does not belong to it.` }],
        continue: true,
      };
    };
    pi.on('turn_end', pull);
    pi.on('agent_before_settle', pull);
    // Every worker's system prompt names the same working directory. A task
    // that follows another starts from a copy of that task's session, in its
    // own directory; Pi records the new directory as a later system update,
    // but folds it into the first system message for providers without
    // mid-conversation system messages, and then nothing of the copied
    // history is in the provider's prefix cache. The brief names the task's
    // directory, and its shell and file tools start there.
    pi.on('before_agent_start', (event) => { event.systemPromptOptions.cwd = WORKER_CWD; });
  }

  pi.on('session_start', (_event, ctx) => {
    stopped = false;
    // Other session_start handlers (including built-in MCP) must run before
    // waiting for their connections. A UI notification is RPC telemetry, not
    // a model message or a user turn.
    void ready(ctx).then(() => {
      if (!stopped) ctx.ui.notify(`${PI_MCP_STATUS}:ready`, 'info');
    }).catch(() => {
      if (!stopped) ctx.ui.notify(`${PI_MCP_STATUS}:failed`, 'error');
    });
  });

  async function ready(ctx) {
    // Pi gives file-configured servers priority over extension registrations.
    // Fail rather than silently connecting this bot to a different server.
    const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
    for (const file of [path.join(agentDir, 'mcp.json'), path.join(ctx.cwd, '.pi', 'mcp.json')]) {
      let contents;
      try { contents = fs.readFileSync(file, 'utf8'); } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (Object.keys(JSON.parse(contents).mcpServers ?? {}).some((name) => name.replaceAll('-', '_') === 'personal_agent')) {
        throw new Error('personal_agent is reserved for the daemon session');
      }
    }
    const definitions = await listTools(actionEndpoint('mcp'));
    const names = definitions.map(({ name }) => `mcp__personal_agent__${name}`);
    if (!names.length) throw new Error('Core offered no tools');
    const deadline = Date.now() + 10_000;
    while (!stopped && Date.now() < deadline) {
      const active = new Set(pi.getActiveTools());
      const direct = new Set(pi.getAllTools().filter((tool) => tool.exposure === 'direct').map((tool) => tool.name));
      if (names.every((name) => active.has(name) && direct.has(name))) {
        // OpenViking SuperAgent owns OpenViking: the extension of Pi's own registers bare
        // openviking_* tools, which must not be here (ov-isolation.mjs).
        const foreign = pi.getAllTools().map((tool) => tool.name).filter((name) => /^openviking_/.test(name));
        if (foreign.length) throw new Error(`Pi loaded OpenViking's own extension (${foreign.join(', ')}); OpenViking SuperAgent runs Pi without it`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('Pi did not expose the Core MCP tools directly');
  }
}
