// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OMP loads this extension instead of Pi's pi-mcp-extension.mjs. It registers
// the daemon's tools directly and applies the same shell and task-input rules.
// Tool names are registered directly and keep the Core names; this host has
// no MCP server registration API and adds no mcp__personal_agent__ prefix.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inlineImageBlocks } from '../src/inline-images.mjs';
import { listTools as listCoreTools, callTool as callCoreTool } from '../src/actions/client.mjs';
import { RouterToolBudget } from '../src/router-tool-budget.mjs';

const PI_MCP_STATUS = 'personal-agent-mcp';

function endpointFromEnv(env = process.env) {
  const raw = env.PERSONAL_AGENT_MCP_CONFIG;
  if (!raw) throw new Error('PERSONAL_AGENT_MCP_CONFIG missing; tools only exist inside a daemon runtime');
  const cfg = JSON.parse(raw);
  const args = cfg.args || [];
  const socketIndex = args.indexOf('--socket');
  const authorityIndex = args.indexOf('--authority');
  if (socketIndex === -1 || authorityIndex === -1) throw new Error('socket/authority not found in PERSONAL_AGENT_MCP_CONFIG');
  const timeout = (cfg.timeout ?? 60) * 1000;
  return { socketPath: args[socketIndex + 1], authority: args[authorityIndex + 1], client: 'mcp', timeout };
}

function listTools(ep) { return listCoreTools(ep, { signal: AbortSignal.timeout(ep.timeout) }); }
function callTool(ep, tool, input, signal) {
  const timeout = AbortSignal.timeout(ep.timeout);
  return callCoreTool(ep, tool, input, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

function schemaToZod(z, schema, required = true) {
  const wrap = (node) => (required ? node : node.optional());
  if (!schema || typeof schema !== 'object') return wrap(z.any());
  // Type.Unsafe and z.any both drop these constraints. Do not register a tool
  // whose schema would become more permissive before OMP validates its calls.
  const unsupported = ['anyOf', 'oneOf', 'allOf', '$ref'].find((key) => Object.hasOwn(schema, key));
  if (unsupported) throw new Error(`unsupported JSON Schema construct: ${unsupported}`);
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
      const keys = Object.keys(props);
      const additional = schema.additionalProperties;
      const additionalSchema = additional && typeof additional === 'object' ? schemaToZod(z, additional, true) : null;
      if (!keys.length && additional !== false) {
        // OMP validates and strips unknown keys before execute. A closed empty
        // object would erase schedules, cards and delivery inputs here.
        node = additionalSchema ? z.record(z.string(), additionalSchema) : z.record(z.string(), z.any());
        break;
      }
      const shape = {};
      for (const [k, v] of Object.entries(props)) shape[k] = schemaToZod(z, v, req.has(k));
      node = z.object(shape);
      // JSON Schema allows undeclared keys unless additionalProperties is
      // false. OMP's default object validator strips them, so preserve open
      // objects and reject unknown fields on closed ones before Core sees them.
      if (additional === false) node = node.strict();
      else if (additionalSchema) {
        const valueSchema = additionalSchema;
        node = node.passthrough().superRefine((value, ctx) => {
          for (const [key, item] of Object.entries(value)) {
            if (Object.hasOwn(shape, key)) continue;
            const result = valueSchema.safeParse(item);
            if (!result.success) {
              for (const issue of result.error.issues) ctx.addIssue({ path: [key, ...issue.path], message: issue.message });
            }
          }
        });
      } else node = node.passthrough();
      break;
    }
    default: node = z.any();
  }
  return wrap(node);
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
        async execute(_id, params, signal) {
          const result = await callTool(ep, tool.name, params, signal);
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

  // OMP's extension model query resolves selectors to real Model objects.
  // Each handler receives the session context it needs as its fifth argument.

  // Model and effort changes stay on the daemon's Core tools, as on Pi.
  if (!isWorker) {
    try {
      pi.registerTool({
        name: 'vika_set_thinking', label: '调整思考档位', loadMode: 'essential',
        description: 'Adjust reasoning effort: off, minimal, low, medium, high, xhigh or max. Prefer low or off for simple questions; use high for analysis and planning. Return to the previous level after the task.',
        parameters: pi.zod.object({ level: pi.zod.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) }),
        async execute(_id, params, _signal, _onUpdate, ctx) {
          pi.setThinkingLevel(params.level);
          return { content: [{ type: 'text', text: `思考档位已切换为 ${params.level}` }] };
        },
      });
    } catch { /* 非阻塞 */ }
    try {
      pi.registerTool({
        name: 'vika_switch_model', label: '切换模型', loadMode: 'essential',
        description: 'Switch the current session model by its provider/model selector. The selector is checked against the models available in this OMP session. Use task_create for large multi-step work.',
        parameters: pi.zod.object({ model: pi.zod.string().min(1) }),
        async execute(_id, params, _signal, _onUpdate, ctx) {
          const model = ctx?.models?.resolve(params.model);
          if (!model) throw new Error(`OMP 找不到模型 ${params.model}`);
          const changed = await pi.setModel(model);
          if (!changed) throw new Error(`OMP 拒绝切换到 ${params.model}`);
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
    const budget = new RouterToolBudget(Number.isFinite(workBudget) ? workBudget : Infinity);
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

  // A worker keeps accepting task inputs until no new input remains. OMP 19.1.1
  // has no before_agent_start.systemPromptOptions, so there is no Pi-style cwd
  // override to apply here.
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
      if (ctxText) {
        try {
          // OMP returns a Promise; a synchronous try cannot catch its rejection.
          await pi.sendUserMessage(ctxText);
        } catch (error) {
          console.warn('vika_bridge_task_input_failed', error?.message ?? error);
        }
      }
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
