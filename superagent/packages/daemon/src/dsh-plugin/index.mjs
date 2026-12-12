// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The OVSA sessions plugin: the only OVSA code that runs inside the DSH process
// (SPEC §5.6). It keeps the bind table `ovsa/session/bind` fills and, on
// `agent/created` before the first turn, corrects a router's preset and
// decorates the agent with its policy, MCP closure, guard, skills and permission
// preset. A reused session gets the current turn's authority token through
// `ovsa/session/authority` before its first request.

import path from 'node:path';
import { createMcpHandler } from '../actions/mcp.mjs';
import {
  DSH_MODULES_SERVICE, DSH_PRESET_IDS, DSH_SESSION_SERVICE, routerShellRefusal,
} from '../dsh-profile.mjs';
import { ROUTER_WORK_TOOL_BUDGET, RouterToolBudget } from '../router-tool-budget.mjs';

export const name = 'ovsa-sessions';
// `agentPresets` for the role correction, the bridge's module service for the
// DSH packages this plugin decorates with. Neither OVSA's nor a copied DSH
// install may be resolved from this file (SPEC §5.6).
export const inject = ['agentPresets', DSH_MODULES_SERVICE];

const ROLES = new Set(Object.keys(DSH_PRESET_IDS));
const MCP_TOOL_PREFIX = 'mcp__personal_agent__';
// A tools/list that never answers fails creation instead of hanging the hook.
const MCP_LIST_TIMEOUT_MS = 30_000;

/**
 * Validate one `BindSpec` (SPEC §5.2); `authority` never leaves this closure.
 * @param spec - the `ovsa/session/bind` spec.
 * @returns a frozen, normalized bind spec.
 */
export function normalizeBindSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('ovsa/session/bind requires a spec object');
  }
  const { role, owner, policy, cwd, socketPath, authority, skillDirs = [] } = spec;
  if (!ROLES.has(role)) {
    throw new Error(`ovsa/session/bind requires role router or worker, got ${JSON.stringify(role)}`);
  }
  for (const [field, value] of Object.entries({ owner, policy, cwd, socketPath, authority })) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`ovsa/session/bind requires a non-empty ${field}`);
    }
  }
  if (!Array.isArray(skillDirs) || skillDirs.some(dir => typeof dir !== 'string' || dir.trim() === '')) {
    throw new Error('ovsa/session/bind skillDirs must be an array of non-empty paths');
  }
  return Object.freeze({
    role, owner, policy, cwd: path.resolve(cwd), socketPath,
    skillDirs: Object.freeze([...skillDirs]), authority,
  });
}

/**
 * Install the plugin.
 * @param ctx - plugin context (`agentPresets` and the bridge's module service injected).
 */
export async function apply(ctx) {
  const modules = ctx.get(DSH_MODULES_SERVICE);
  if (typeof modules?.createMcpToolDefinition !== 'function' || typeof modules?.skillFilesystem?.apply !== 'function') {
    throw new Error('OVSA sessions plugin requires the bridge\'s DSH module service');
  }
  const { createMcpToolDefinition, skillFilesystem } = modules;

  /**
   * @typedef {object} BindRecord
   * @property {string} sessionId
   * @property {Readonly<object>} spec
   * @property {boolean} closed - sealed by release; the guard refuses from here on.
   * @property {Promise<object>|null} releasing
   * @property {AbortController} abort
   * @property {RouterToolBudget|null} budget - router budget, one per session.
   * @property {object|null} agent - the root agent, once created.
   * @property {string} authority - the token of the current turn.
   * @property {{socketPath: string, authority: string, client: string}} endpoint -
   *   shared by every closure of this bind; its authority moves with the turn.
   */
  /** @type {Map<string, BindRecord>} */
  const binds = new Map();

  /**
   * Insert one bind before creation or resume: `agent/created` reads it.
   * @param {{sessionId: string, spec: object}} params - the wire params.
   * @returns {{sessionId: string, role: string}}
   */
  function bind(params) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) throw new Error('ovsa/session/bind requires a non-empty sessionId');
    if (binds.has(sessionId)) throw new Error(`OVSA session ${sessionId} is already bound`);
    // A session the native server already owns cannot change role in place.
    if (ctx.get('agents')?.get?.(sessionId) !== undefined) {
      throw new Error(`OVSA session ${sessionId} already exists`);
    }
    const spec = normalizeBindSpec(params?.spec);
    binds.set(sessionId, {
      sessionId, spec, closed: false, releasing: null,
      abort: new AbortController(),
      budget: spec.role === 'router' ? new RouterToolBudget(ROUTER_WORK_TOOL_BUDGET) : null,
      agent: null,
      authority: spec.authority,
      endpoint: { socketPath: spec.socketPath, authority: spec.authority, client: 'ovsa' },
    });
    return { sessionId, role: spec.role };
  }

  /**
   * Point a live session at the current turn's token. Every closure shares the
   * endpoint object, so this reaches the registered tools before the next call.
   * @param {{sessionId: string, authority: string}} params - the wire params.
   * @returns {{sessionId: string, authority: 'current'}}
   */
  function setAuthority(params) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) throw new Error('ovsa/session/authority requires a non-empty sessionId');
    const rec = binds.get(sessionId);
    if (!rec) throw new Error(`OVSA session ${sessionId} is not bound`);
    if (rec.closed) throw new Error(`OVSA session ${sessionId} is sealed`);
    const authority = typeof params?.authority === 'string' ? params.authority.trim() : '';
    if (!authority) throw new Error('ovsa/session/authority requires a non-empty authority');
    rec.authority = authority;
    rec.endpoint.authority = authority;
    return { sessionId, authority: 'current' };
  }

  /**
   * Seal one session (SPEC §5.1, EVIDENCE S3): stop admitting work, drain
   * descendants, stay resident. The server has no `session/close`, so the
   * daemon recycles the process later. Idempotent.
   * @param {string} sessionId - the bound session.
   * @returns {Promise<{sealed: true}>}
   */
  function release(sessionId) {
    const rec = binds.get(sessionId);
    if (!rec) throw new Error(`OVSA session ${sessionId} is not bound`);
    if (rec.releasing) return rec.releasing;
    // Set before any await: every later guard call is refused immediately.
    rec.closed = true;
    rec.releasing = (async () => {
      rec.abort.abort(new Error('OVSA session released'));
      try {
        if (rec.agent) await ctx.get('subagents')?.drainDescendants([rec.agent]);
      } catch (error) {
        // A drain failure must not resurrect a sealed session; the daemon's
        // process recycle is what finally reclaims it.
        rec.drainError = error instanceof Error ? error.message : String(error);
      }
      return { sealed: true };
    })();
    return rec.releasing;
  }

  /**
   * The execution guard, monotonic so no later listener can undo a denial
   * (SPEC §5.5, §5.7.3).
   * @param {BindRecord} rec - owning bind.
   * @param {RouterToolBudget|null} budget - this agent's router budget, when it has one.
   * @param {object} execution - the tool execution.
   * @returns {string|undefined} the model-facing denial reason.
   */
  function guardReason(rec, budget, execution) {
    if (rec.closed) return 'OVSA task authority ended';
    if (budget === null) return undefined;
    const toolName = String(execution?.name ?? '');
    // Counted before the shell checks, exactly as the Pi router does: a refused
    // sleep still spent the call.
    const reason = budget.check(toolName);
    if (reason) return reason;
    if (toolName !== 'bash' && toolName !== 'pwsh') return undefined;
    return routerShellRefusal(execution?.arguments?.command);
  }

  /**
   * Register the session-local MCP closure on the bind's endpoint; neither its
   * socket nor its authority is inherited from the host environment.
   * @param {object} agent - the live agent.
   * @param {BindRecord} rec - the bind that owns it.
   * @param {boolean} readOnly - a subagent keeps the closure read-only.
   */
  async function registerMcpClosure(agent, rec, readOnly) {
    const handle = createMcpHandler(rec.endpoint, { readOnly });
    const { result: { tools } } = await handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { signal: AbortSignal.any([rec.abort.signal, AbortSignal.timeout(MCP_LIST_TIMEOUT_MS)]) },
    );
    if (rec.closed) throw new Error('OVSA task authority ended');
    for (const tool of tools) {
      agent.ctx.tools.register(createMcpToolDefinition(agent.ctx, {
        name: `${MCP_TOOL_PREFIX}${tool.name}`,
        rawName: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        call: async (args, execution) => {
          if (rec.closed) throw new Error('OVSA task authority ended');
          const response = await handle(
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: args } },
            { signal: AbortSignal.any([execution.signal, rec.abort.signal]) },
          );
          return response.result;
        },
      }));
    }
  }

  /**
   * Apply what one session alone owns, before its first turn.
   * @param {object} agent - the live agent.
   * @param {BindRecord} rec - the bind that owns it.
   * @param {object} options
   * @param {boolean} options.readOnly - withhold the delivery tools from the MCP closure.
   * @param {RouterToolBudget|null} options.budget - router work budget, or null.
   */
  async function decorate(agent, rec, { readOnly, budget }) {
    if (rec.closed) throw new Error('OVSA task authority ended');
    // DSH creates the session in the shared cwd; move it to the bind's own
    // directory before the first turn composes its workspace and prompt.
    const workingDirectory = ctx.get('workingDirectory');
    if (!workingDirectory || typeof workingDirectory.set !== 'function') {
      throw new Error('OVSA: the DSH working-directory service is not mounted');
    }
    await workingDirectory.set(agent, rec.spec.cwd);
    await agent.ctx.plugin(skillFilesystem, {
      includeDefaultRoots: false,
      customSkillDirs: [...rec.spec.skillDirs],
      watch: false,
    }).await();
    agent.ctx.tools.guard(execution => guardReason(rec, budget, execution));
    agent.ctx.systemPrompt.section({
      name: 'ovsa-policy', order: 9999, interpolate: false, text: rec.spec.policy,
    });
    await registerMcpClosure(agent, rec, readOnly);
    ctx.get('permissionPresets')?.set(agent.session, 'danger-full-access');
  }

  // A fresh router arrives on the registry default and moves onto its own preset
  // here. A resume is never repaired: a missing or mismatched recorded preset is
  // refused, and the daemon reopens the session fresh instead (SPEC §5.6, §5.9).
  ctx.on('agent/created', async ({ agent, source }) => {
    const header = agent.session.header;
    const rec = binds.get(agent.id);
    if (!rec) {
      if (header.origin !== 'subagent') {
        // Refusing aborts creation; the id stays registered but unusable
        // (SPEC §5.7.6, R7-G2 finding 4).
        throw new Error(`OVSA: refusing to create unbound root session ${agent.id}`);
      }
      const parent = binds.get(header.parentSession);
      if (!parent) throw new Error(`OVSA: unknown subagent owner for ${agent.id}`);
      // A subagent inherits the worker preset its parent's `tool-subagent`
      // declares, and shares the parent's authority read-only.
      await decorate(agent, parent, { readOnly: true, budget: null });
      return;
    }
    if (rec.closed) throw new Error(`OVSA: session ${agent.id} is sealed`);
    const expected = DSH_PRESET_IDS[rec.spec.role];
    const recorded = ctx.agentPresets.presetForSession(agent.session);
    if (source === 'resume') {
      if (recorded == null) {
        throw new Error(`OVSA: session ${agent.id} has no stored preset; open it fresh instead of resuming`);
      }
      if (recorded !== expected) {
        throw new Error(`OVSA: stored preset ${recorded} is not ${expected}`);
      }
    } else if (recorded !== expected) {
      await ctx.agentPresets.select(agent, expected);
    }
    rec.agent = agent;
    await decorate(agent, rec, { readOnly: false, budget: rec.budget });
  });

  // A router's work budget is per turn; steering more input never replenishes it.
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/start') binds.get(session.id)?.budget?.reset();
  });

  ctx.provide(DSH_SESSION_SERVICE, {
    bind,
    setAuthority,
    release,
    get: sessionId => binds.get(sessionId),
    get size() { return binds.size; },
  });
}
