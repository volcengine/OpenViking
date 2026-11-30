// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OMP loads this extension instead of Pi's pi-mcp-extension.mjs. It registers
// the daemon's tools directly and applies the same shell and task-input rules.
// Pi's MCP registration prefixes tool names with mcp__personal_agent__; this
// host has no MCP server registration API, so the compatibility launcher adds
// the prefix before exposing these tools to the model.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inlineImageBlocks } from '../src/inline-images.mjs';

const AUTHORITY_HEADER = 'x-agent-authority';
const CLIENT_HEADER = 'x-agent-client';
const PI_MCP_STATUS = 'personal-agent-mcp';
const WORKER_CWD = 'the task directory your brief names ("Your directory: …"); your shell and file tools start there';

function endpointFromEnv(env = process.env) {
  const raw = env.PERSONAL_AGENT_MCP_CONFIG;
  if (!raw) throw new Error('PERSONAL_AGENT_MCP_CONFIG missing; tools only exist inside a daemon runtime');
  const cfg = JSON.parse(raw);
  const args = cfg.args || [];
  const s = args.indexOf('--socket');
  const a = args.indexOf('--authority');
  if (s === -1 || a === -1) throw new Error('socket/authority not found in PERSONAL_AGENT_MCP_CONFIG');
  return { socketPath: args[s + 1], authority: args[a + 1], client: 'mcp', timeoutMs: (cfg.timeout ?? 60) * 1000 };
}

function requestAction(ep, method, route, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? '' : JSON.stringify(body);
    const req = http.request({
      socketPath: ep.socketPath, path: route, method,
      headers: {
        [AUTHORITY_HEADER]: ep.authority,
        [CLIENT_HEADER]: ep.client,
        ...(body === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      },
      timeout: ep.timeoutMs,
    }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(out)); } catch { reject(new Error(`agent tool endpoint returned HTTP ${res.statusCode}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('agent tool request timed out')));
    req.once('error', reject);
    req.end(payload);
  });
}

async function listTools(ep) { return (await requestAction(ep, 'GET', '/v1/tools')).tools; }
async function callTool(ep, tool, input) {
  const resp = await requestAction(ep, 'POST', '/v1/call', { tool, input });
  if (!resp.ok) throw new Error(resp.error || 'agent tool failed');
  return resp.result;
}

function schemaToZod(z, schema, required = true) {
  const wrap = (node) => (required ? node : node.optional());
  if (!schema || typeof schema !== 'object') return wrap(z.any());
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return wrap(schema.enum.every((v) => typeof v === 'string') ? z.enum(schema.enum) : z.any());
  }
  let node;
  switch (schema.type) {
    case 'string': node = z.string(); break;
    case 'number': case 'integer': node = z.number(); break;
    case 'boolean': node = z.boolean(); break;
    case 'array': node = z.array(schema.items ? schemaToZod(z, schema.items, true) : z.any()); break;
    case 'object': {
      const props = schema.properties || {};
      const req = new Set(schema.required || []);
      const shape = {};
      for (const [k, v] of Object.entries(props)) shape[k] = schemaToZod(z, v, req.has(k));
      node = z.object(shape);
      break;
    }
    default: node = z.any();
  }
  return wrap(node);
}

function makeBudget(limit) {
  let used = 0;
  return {
    reset: () => { used = 0; },
    check: (name) => {
      const isWork = name === 'bash' || name === 'powershell' || name === 'read' || name === 'edit' || name === 'write' || name === 'grep' || name === 'find' || name === 'ls' || name === 'eval';
      if (!isWork) return null;
      used += 1;
      return used > limit ? `Your own work-tool budget for this run (${limit}) is spent; hand the rest to a task (task_create).` : null;
    },
  };
}

export default async function vikaBridge(pi) {
  const isWorker = process.env.PERSONAL_AGENT_TASK_INPUTS === '1';
  pi.setLabel('Vika Bridge');

  const ep = endpointFromEnv();

  // Fail closed if the user configured a server under the daemon's reserved
  // name, matching Pi's personal_agent conflict check.
  {
    const home = process.env.HOME || os.homedir();
    const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(home, '.omp', 'agent');
    for (const file of [path.join(agentDir, 'mcp.json'), path.join(process.cwd(), '.omp', 'mcp.json')]) {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        continue;
      }
      let servers = {};
      try { servers = JSON.parse(raw).mcpServers ?? {}; } catch { continue; }
      const clash = Object.keys(servers).some((n) => n.replaceAll('-', '_') === 'personal_agent');
      if (clash) {
        throw new Error(`personal_agent is reserved for the daemon session; remove it from ${file}`);
      }
    }
  }

  const tools = await listTools(ep);
  const requiredNames = [...new Set(tools.map((t) => t?.name).filter(Boolean))];
  const registeredNames = [];
  const registrationErrors = [];
  for (const tool of tools) {
    if (!tool?.name || !tool?.description) {
      registrationErrors.push(new Error('Core returned a tool without a name or description'));
      continue;
    }
    try {
      pi.registerTool({
        name: tool.name,
        label: tool.title || tool.name,
        description: tool.description,
        loadMode: 'essential',
        parameters: schemaToZod(pi.zod, tool.inputSchema || { type: 'object' }),
        async execute(_id, params) {
          const result = await callTool(ep, tool.name, params);
          const text = typeof result?.text === 'string' ? result.text : JSON.stringify(result?.data ?? result ?? {}, null, 2);
          const images = await inlineImageBlocks(result?.media);
          return { content: [{ type: 'text', text }, ...images], details: { data: result?.data ?? null } };
        },
      });
      registeredNames.push(tool.name);
    } catch (error) {
      registrationErrors.push(error);
    }
  }
  const registered = registeredNames.length;
  const total = requiredNames.length;
  pi.logger?.info?.(`vika-bridge: ${registered}/${total} tools (${isWorker ? 'worker' : 'router'}) from ${ep.socketPath}`);

  // Model and effort changes stay on the daemon's Core tools, as on Pi.
  if (!isWorker) {
    try {
      pi.registerTool({
        name: 'vika_set_thinking', label: '调整思考档位', loadMode: 'essential',
        description: 'Adjust reasoning effort: off, low, medium or high. Prefer low or off for simple questions; use high for analysis and planning. Return to the previous level after the task.',
        parameters: pi.zod.object({ level: pi.zod.enum(['off', 'low', 'medium', 'high']) }),
        async execute(_id, params) {
          await pi.setThinkingLevel(params.level);
          return { content: [{ type: 'text', text: `思考档位已切换为 ${params.level}` }] };
        },
      });
    } catch { /* 非阻塞 */ }
    try {
      pi.registerTool({
        name: 'vika_switch_model', label: '切换模型', loadMode: 'essential',
        description: 'Switch the current session model: stepfun/step-3.7-flash for lightweight work, stepfun/step-5-preview for deeper reasoning. Use task_create for large multi-step work.',
        parameters: pi.zod.object({ model: pi.zod.enum(['stepfun/step-3.7-flash', 'stepfun/step-5-preview']) }),
        async execute(_id, params) {
          await pi.setModel(params.model);
          return { content: [{ type: 'text', text: `模型已切换为 ${params.model}` }] };
        },
      });
    } catch { /* 非阻塞 */ }
  }

  // Apply the same shell limits and router work budget as Pi's extension.
  const shellLimit = Number(process.env.PERSONAL_AGENT_SHELL_LIMIT_S);
  const workBudget = Number(process.env.PERSONAL_AGENT_WORK_TOOL_BUDGET);
  const shellDefault = Number(process.env.PERSONAL_AGENT_SHELL_DEFAULT_S);
  const shellMax = Number(process.env.PERSONAL_AGENT_SHELL_MAX_S);
  const shellTool = (name) => name === 'bash' || name === 'powershell';
  if (shellLimit > 0 && !isWorker) {
    // A workers router has a capped shell, cannot sleep, and has a work budget.
    const budget = makeBudget(Number.isFinite(workBudget) ? workBudget : Infinity);
    pi.on('agent_start', () => budget.reset());
    pi.on('tool_call', (event) => {
      const reason = budget.check(event.toolName);
      if (reason) return { block: true, reason };
      if (!shellTool(event.toolName) || !event.input) return undefined;
      if (/(^|[\s;&|(`])(?:sleep|Start-Sleep|Wait-(?:Event|Process|Job|Debugger))\b/i.test(String(event.input.command ?? ''))) {
        return { block: true, reason: 'Your own shell may not sleep or wait; hand work that waits to a task (task_create).' };
      }
      const timeout = Number(event.input.timeout);
      event.input.timeout = timeout > 0 ? Math.min(timeout, shellLimit) : shellLimit;
      return undefined;
    });
  } else if (shellDefault > 0) {
    // A worker gets a default and a maximum timeout, but may sleep.
    pi.on('tool_call', (event) => {
      if (!shellTool(event.toolName) || !event.input) return undefined;
      const timeout = Number(event.input.timeout);
      const chosen = timeout > 0 ? timeout : shellDefault;
      event.input.timeout = shellMax > 0 ? Math.min(chosen, shellMax) : chosen;
      return undefined;
    });
  }

  // viking:// URIs belong to OpenViking tools, not local file tools.
  const GUARDED = new Set(['read', 'grep', 'find', 'glob']);
  pi.on('tool_call', (event) => {
    if (!GUARDED.has(event.toolName) || !event.input) return undefined;
    const arg = String(event.input.path ?? event.input.file ?? event.input.pattern ?? '');
    if (arg.includes('viking://')) {
      return { block: true, reason: 'Use the openviking_* tools (openviking_read, openviking_find, openviking_grep) for viking:// URIs; do not pass them to a local file tool.' };
    }
    return undefined;
  });

  // A worker keeps accepting task inputs until no new input remains, with the
  // same stable cwd marker used for copied Pi sessions.
  if (isWorker) {
    const pull = async () => {
      let r;
      try { r = await callTool(ep, 'task_check', {}); } catch { return undefined; }
      if (!r?.data?.count) return undefined;
      return `[task input] ${r.text}\nHandle what changes or answers your task; hand back with task_handback what does not belong to it.`;
    };
    // settle 前续命: 本要结束的 run 继续消化新输入
    pi.on('session_stop', async () => {
      const ctxText = await pull();
      if (ctxText) return { continue: true, additionalContext: ctxText };
      return undefined;
    });
    // 闲置兜底: turn 结束后发现新输入则开启新一轮
    pi.on('turn_end', async () => {
      const ctxText = await pull();
      if (ctxText) { try { pi.sendUserMessage(ctxText); } catch { /* Non-blocking wake-up. */ } }
    });
    // Keep copied sessions' cwd stable for provider prefix caching.
    pi.on('before_agent_start', (event) => {
      try { if (event?.systemPromptOptions) event.systemPromptOptions.cwd = WORKER_CWD; } catch { /* OMP 事件形状差异则跳过 */ }
    });
  }

  // Publish readiness only when every offered Core tool is actually active.
  // A partial bridge must fail startup, not run without routing or delivery.
  pi.on('session_start', async (_event, ctx) => {
    let ready = total > 0 && registered === total && registrationErrors.length === 0;
    const deadline = Date.now() + 10_000;
    try {
      while (ready && Date.now() < deadline) {
        const active = new Set(pi.getActiveTools?.() ?? []);
        const all = pi.getAllTools?.() ?? [];
        const own = new Set(all.map((tool) => tool.name).filter((name) => requiredNames.includes(name)));
        if (requiredNames.every((name) => active.has(name) && own.has(name))) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const active = new Set(pi.getActiveTools?.() ?? []);
      const all = pi.getAllTools?.() ?? [];
      const own = new Set(all.map((tool) => tool.name).filter((name) => requiredNames.includes(name)));
      ready = ready && requiredNames.every((name) => active.has(name) && own.has(name));
      if (ready && all.some((tool) => /^openviking_/.test(tool.name) && !own.has(tool.name))) {
        throw new Error('OMP loaded OpenViking tools directly; the daemon owns OpenViking access');
      }
    } catch (error) {
      ready = false;
      pi.logger?.warn?.(`vika-bridge readiness failed: ${error?.message || error}`);
    }
    try { ctx.ui.notify(`${PI_MCP_STATUS}:${ready ? 'ready' : 'failed'}`, ready ? 'info' : 'error'); } catch { /* No UI context. */ }
  });

  return { registered, total, isWorker };
}
