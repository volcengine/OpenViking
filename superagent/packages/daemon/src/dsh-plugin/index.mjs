// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The only OVSA code that runs inside the DSH process (SPEC §5.6): the bind
// table, the per-session decoration before the first turn, and the authority a
// reused session takes before its next request.

import { createMcpHandler } from '../actions/mcp.mjs';
import {
  DSH_MODULES_SERVICE, DSH_NOTIFICATIONS, DSH_PRESET_IDS, DSH_SESSION_SERVICE,
  DSH_SESSIONS_ROW_ID, normalizeDshBindAttempt, normalizeDshBindSpec, sameDshBindSpec,
} from '../dsh-contract.mjs';
import { routerShellRefusal } from '../dsh-profile.mjs';
import { ROUTER_WORK_TOOL_BUDGET, RouterToolBudget } from '../router-tool-budget.mjs';
import { createOvsEventStream } from './events.mjs';

export const name = DSH_SESSIONS_ROW_ID;
// `agentPresets` for the role correction; the bridge's service for the DSH
// packages this file may not resolve itself (SPEC §5.6).
export const inject = ['agentPresets', DSH_MODULES_SERVICE];

const MCP_TOOL_PREFIX = 'mcp__personal_agent__';
// A tools/list that never answers fails creation instead of hanging the hook.
const MCP_LIST_TIMEOUT_MS = 30_000;

export const normalizeBindSpec = normalizeDshBindSpec;

export async function apply(ctx) {
  const modules = ctx.get(DSH_MODULES_SERVICE);
  if (typeof modules?.createMcpToolDefinition !== 'function' || typeof modules?.skillFilesystem?.apply !== 'function') {
    throw new Error('OVSA sessions plugin requires the bridge\'s DSH module service');
  }
  // The bridge supplies the event hub; without its notify the plugin would
  // have to swallow events silently, so a missing hub fails activation.
  const bridgeEvents = modules.events;
  if (typeof bridgeEvents?.isSubscribed !== 'function' || typeof bridgeEvents?.notify !== 'function') {
    throw new Error('OVSA sessions plugin requires the bridge\'s event notify service');
  }
  const { createMcpToolDefinition, skillFilesystem } = modules;

// One session's bind: its spec, seal/release state, agent and endpoint.
  const binds = new Map();
  // A tombstone keeps a lost bind's late attempt from reserving the id again;
  // it is scoped to the attempt, so a fresh lease can still bind the same id.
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

  // OVSA event wire: only a bound, unsealed root session is eligible; `seq`
  // resets with a new bind and never counts a drop type, status or gap.
  const eventStream = createOvsEventStream({
    events: bridgeEvents,
    isEligible: (sessionId) => {
      const rec = binds.get(sessionId);
      return Boolean(rec) && !rec.closed && !rec.releasing;
    },
  });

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
    binds.set(sessionId, { sessionId, spec, closed: false, releasing: null, abort: new AbortController(),
      budget: spec.role === 'router' ? new RouterToolBudget(ROUTER_WORK_TOOL_BUDGET) : null,
      agent: null, authority: spec.authority, attempt,
      endpoint: { socketPath: spec.socketPath, authority: spec.authority, client: 'ovsa' } });
    eventStream.reset(sessionId);
    return { sessionId, role: spec.role };
  }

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
    rec.closed = true;
    eventStream.reset(sessionId);
    rec.releasing = (async () => {
      rec.abort.abort(new Error('OVSA session released'));
      try {
        if (rec.agent) await ctx.get('subagents')?.drainDescendants([rec.agent]);
      } catch (error) {
        // A drain failure must not resurrect a sealed session; the daemon's
        rec.drainError = error instanceof Error ? error.message : String(error);
      }
      return { sealed: true };
    })();
    return rec.releasing;
  }

  // Roll back a bind that never produced an agent: the failed create/resume
  // A bind whose agent exists cannot be removed safely (its guards and tool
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
    if (fence && rec.attempt !== fence) return { sessionId: id, abandoned: false, stale: true };
    if (rec.releasing) await rec.releasing.catch(() => {});
    if (rec.agent || ctx.get('agents')?.get?.(id) !== undefined) {
      await release(id);
      rememberAbandoned(id, fence);
      return { sessionId: id, abandoned: false, sealed: true };
    }
    rec.closed = true;
    eventStream.reset(id);
    rec.abort.abort(new Error('OVSA session abandoned'));
    binds.delete(id);
    rememberAbandoned(id, fence);
    return { sessionId: id, abandoned: true };
  }

// The execution guard, monotonic so no later listener can undo a denial.
  function guardReason(rec, budget, execution) {
    if (rec.closed) return 'OVSA task authority ended';
    if (budget === null) return undefined;
    const toolName = String(execution?.name ?? '');
    const reason = budget.check(toolName);
    if (reason) return reason;
    if (toolName !== 'bash' && toolName !== 'pwsh') return undefined;
    return routerShellRefusal(execution?.arguments?.command);
  }

  async function registerMcpClosure(agent, rec, readOnly) {
    const handle = createMcpHandler(rec.endpoint, { readOnly });
    const { result: { tools } } = await handle(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { signal: AbortSignal.any([rec.abort.signal, AbortSignal.timeout(MCP_LIST_TIMEOUT_MS)]) },
    );
    if (rec.closed) throw new Error('OVSA task authority ended');
    for (const tool of tools) {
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

  async function decorate(agent, rec, { readOnly, budget }) {
    if (rec.closed) throw new Error('OVSA task authority ended');
    const workingDirectory = ctx.get('workingDirectory');
    if (!workingDirectory || typeof workingDirectory.set !== 'function') {
      throw new Error('OVSA: the DSH working-directory service is not mounted');
    }
    await workingDirectory.set(agent, rec.spec.cwd);
    await agent.ctx.plugin(skillFilesystem, { includeDefaultRoots: false, customSkillDirs: [...rec.spec.skillDirs], watch: false }).await();
    agent.ctx.tools.guard(execution => guardReason(rec, budget, execution));
    agent.ctx.systemPrompt.section({ name: 'ovsa-policy', order: 9999, interpolate: false, text: rec.spec.policy });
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
        // (SPEC §5.7.6, R7-G2 finding 4).
        throw new Error(`OVSA: refusing to create unbound root session ${agent.id}`);
      }
      const parent = binds.get(header.parentSession);
      if (!parent) throw new Error(`OVSA: unknown subagent owner for ${agent.id}`);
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
  // The same event feed drives OVSA translation: turn/start resets the budget,
  // is dropped from the wire and takes no sequence number.
  ctx.on(DSH_NOTIFICATIONS.sessionEventPlugin, (session, event) => {
    if (event?.type === 'turn/start') binds.get(session?.id)?.budget?.reset();
    eventStream.onSessionEvent(session, event);
  });
  // `agent/status` carries `{agent, status}`; only bound root sessions become
  // `ovsa/session/status`, which has no seq and does not consume one.
  ctx.on(DSH_NOTIFICATIONS.agentStatus, (payload) => {
    eventStream.onAgentStatus(payload);
  });

  ctx.provide(DSH_SESSION_SERVICE, { bind, abandon, setAuthority, release,
    get: sessionId => binds.get(sessionId), get size() { return binds.size; } });
}
