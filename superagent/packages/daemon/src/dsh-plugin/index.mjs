// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The only OVSA code that runs inside the DSH process (SPEC §5.6): the bind
// table, the per-session decoration before the first turn, and the authority
// a reused session takes before its next request.

import { createMcpHandler } from '../actions/mcp.mjs';
import {
  DSH_MODULES_SERVICE, DSH_NOTIFICATIONS, DSH_PRESET_IDS, DSH_SESSION_SERVICE,
  DSH_SESSIONS_ROW_ID, normalizeDshBindAttempt, normalizeDshBindSpec, sameDshBindSpec,
} from '../dsh-contract.mjs';
import { routerShellRefusal } from '../dsh-profile.mjs';
import { ROUTER_WORK_TOOL_BUDGET, RouterToolBudget } from '../router-tool-budget.mjs';

// The loader addresses this row by the same id the overlay inserts.
export const name = DSH_SESSIONS_ROW_ID;
// `agentPresets` for the role correction, the bridge's service for the DSH
// packages this file may not resolve itself (SPEC §5.6).
export const inject = ['agentPresets', DSH_MODULES_SERVICE];

const MCP_TOOL_PREFIX = 'mcp__personal_agent__';
// A tools/list that never answers fails creation instead of hanging the hook.
const MCP_LIST_TIMEOUT_MS = 30_000;

/** The daemon and this plugin validate one schema; kept as a local alias. */
export const normalizeBindSpec = normalizeDshBindSpec;

/** Install the plugin: the bind table and the `agent/created` decoration. */
export async function apply(ctx) {
  const modules = ctx.get(DSH_MODULES_SERVICE);
  if (typeof modules?.createMcpToolDefinition !== 'function' || typeof modules?.skillFilesystem?.apply !== 'function') {
    throw new Error('OVSA sessions plugin requires the bridge\'s DSH module service');
  }
  const { createMcpToolDefinition, skillFilesystem } = modules;

  /** One session's bind: its spec, seal/release state, agent and endpoint. */
  /** @type {Map<string, BindRecord>} */
  const binds = new Map();
  // A bind whose answer was lost may be rolled back before the request lands.
  // The tombstone keeps that late attempt from reserving the id again; it is
  // scoped to the attempt, so a fresh lease can still bind the same id.
  /** @type {Map<string, string[]>} */
  const abandoned = new Map();
  const ABANDONED_ATTEMPTS_PER_SESSION = 8;
  const ABANDONED_SESSIONS = 256;

  function rememberAbandoned(sessionId, attempt) {
    if (!attempt) return;
    const attempts = abandoned.get(sessionId) ?? [];
    if (!attempts.includes(attempt)) attempts.push(attempt);
    while (attempts.length > ABANDONED_ATTEMPTS_PER_SESSION) attempts.shift();
    abandoned.delete(sessionId);
    abandoned.set(sessionId, attempts);
    while (abandoned.size > ABANDONED_SESSIONS) abandoned.delete(abandoned.keys().next().value);
  }

  function wasAbandoned(sessionId, attempt) {
    return Boolean(attempt) && (abandoned.get(sessionId)?.includes(attempt) ?? false);
  }

  /** Insert one bind before creation or resume: `agent/created` reads it. */
  function bind(params) {
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) throw new Error('ovsa/session/bind requires a non-empty sessionId');
    const attempt = normalizeDshBindAttempt(params?.attempt);
    const existing = binds.get(sessionId);
    if (existing) {
      if (attempt && existing.attempt === attempt) {
        if (existing.closed) throw new Error(`OVSA session ${sessionId} is sealed`);
        const spec = normalizeDshBindSpec(params?.spec);
        if (!sameDshBindSpec(existing.spec, spec)) {
          throw new Error(`OVSA session ${sessionId} bind attempt ${attempt} conflicts with its bound spec`);
        }
        return { sessionId, role: spec.role, reused: true };
      }
      throw new Error(`OVSA session ${sessionId} is already bound`);
    }
    if (wasAbandoned(sessionId, attempt)) {
      throw new Error(`OVSA session ${sessionId} bind attempt ${attempt} was abandoned`);
    }
    // A session the native server already owns cannot change role in place.
    if (ctx.get('agents')?.get?.(sessionId) !== undefined) {
      throw new Error(`OVSA session ${sessionId} already exists`);
    }
    const spec = normalizeDshBindSpec(params?.spec);
    binds.set(sessionId, {
      sessionId, spec, closed: false, releasing: null,
      abort: new AbortController(),
      budget: spec.role === 'router' ? new RouterToolBudget(ROUTER_WORK_TOOL_BUDGET) : null,
      agent: null,
      authority: spec.authority,
      attempt,
      endpoint: { socketPath: spec.socketPath, authority: spec.authority, client: 'ovsa' },
    });
    return { sessionId, role: spec.role };
  }

  // Every closure shares the endpoint object, so this reaches the registered
  // tools before the next call.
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

  // Seal one session (SPEC §5.1, EVIDENCE S3): stop admitting work and drain
  // descendants; the daemon recycles the process later. Idempotent.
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

  // Roll back a bind that never produced an agent: the failed create/resume
  // otherwise leaves the id reserved, and every retry answers "already bound".
  // A bind whose agent exists cannot be removed safely (its guards and tool
  // closures still reference it), so it is sealed and kept instead.
  async function abandon(sessionId, attempt) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!id) throw new Error('ovsa/session/abandon requires a non-empty sessionId');
    const fence = normalizeDshBindAttempt(attempt);
    const rec = binds.get(id);
    if (!rec) {
      rememberAbandoned(id, fence);
      return { sessionId: id, abandoned: false };
    }
    // An abandon from an older attempt must not remove the bind a newer
    // attempt just made for the same id.
    if (fence && rec.attempt !== fence) return { sessionId: id, abandoned: false, stale: true };
    if (rec.releasing) await rec.releasing.catch(() => {});
    if (rec.agent || ctx.get('agents')?.get?.(id) !== undefined) {
      await release(id);
      rememberAbandoned(id, fence);
      return { sessionId: id, abandoned: false, sealed: true };
    }
    rec.closed = true;
    rec.abort.abort(new Error('OVSA session abandoned'));
    binds.delete(id);
    rememberAbandoned(id, fence);
    return { sessionId: id, abandoned: true };
  }

  /** The execution guard, monotonic so no later listener can undo a denial. */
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

  // The session-local MCP closure; neither its socket nor its authority is
  // inherited from the host environment.
  async function registerMcpClosure(agent, rec, readOnly) {
    const handle = createMcpHandler(rec.endpoint, { readOnly });
    const { result: { tools } } = await handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { signal: AbortSignal.any([rec.abort.signal, AbortSignal.timeout(MCP_LIST_TIMEOUT_MS)]) },
    );
    if (rec.closed) throw new Error('OVSA task authority ended');
    for (const tool of tools) {
      // The call budget travels with the tool surface, so DSH can enforce a
      // per-tool deadline; this host keeps no number of its own.
      agent.ctx.tools.register({
        ...createMcpToolDefinition(agent.ctx, {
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
        }),
        ...(tool.timeoutMs === undefined ? {} : { timeoutMs: tool.timeoutMs }),
      });
    }
  }

  /** Apply what one session alone owns, before its first turn. */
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
  ctx.on(DSH_NOTIFICATIONS.sessionEventPlugin, (session, event) => {
    if (event?.type === 'turn/start') binds.get(session.id)?.budget?.reset();
  });

  ctx.provide(DSH_SESSION_SERVICE, {
    bind,
    abandon,
    setAuthority,
    release,
    get: sessionId => binds.get(sessionId),
    get size() { return binds.size; },
  });
}
