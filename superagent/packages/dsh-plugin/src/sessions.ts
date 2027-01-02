// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH sessions of this host, each owned by one connection. A connection
// that ends releases its session, with the subagents and background jobs in it,
// and nothing else.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ActionClient } from './action-client.ts';
import type { DshModules } from './dsh-modules.ts';
import { routerToolDenial } from './guards.ts';
import { presetId, ROUTER_TOOLS, WORKER_TOOLS } from './presets.ts';
import { eventUsage, invalid, ProtocolError, requireService, sessionLost, transcriptEntries, translateEvent } from './protocol.ts';
import type { HostEvent, TranscriptEntry } from './protocol.ts';
import type { AgentHandle, DshAgent, ModelSelection, SessionEvent, SessionSpec } from './types.ts';

const sessionExists = () => new ProtocolError(-32603, 'Session identity already exists', { code: 'SESSION_EXISTS' });
const TRANSCRIPT_MAX_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_PAGE_EVENTS = 256;
// Stop a worker turn that loops on malformed or rejected tool calls instead of
// burning unbounded tokens and wall-clock time.
const MAX_CONSECUTIVE_TOOL_ERRORS = 12;

// What a stored session was made for. Only the same owner, tools, directory and
// policy continue it. `role` names the tools, as in the files written so far.
interface Binding { role: string; owner: string; cwd: string; policy: string }
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const bindingOf = (spec: SessionSpec): Binding =>
  ({ role: spec.preset, owner: spec.owner, cwd: path.resolve(spec.cwd), policy: digest(spec.policy) });

export class SessionHost {
  readonly ctx: any;
  readonly dsh: DshModules;
  readonly bindingDir: string;
  // Every agent, subagents included, to the session that answers for it. Kept
  // until the release: DSH can evict a parent and resume a descendant without
  // making that parent resident again.
  readonly owners = new Map<string, HostedSession>();
  readonly live = new Map<string, HostedSession>();

  constructor({ ctx, dsh, bindingDir }: { ctx: any; dsh: DshModules; bindingDir: string }) {
    this.ctx = ctx;
    this.dsh = dsh;
    this.bindingDir = bindingDir;
    fs.mkdirSync(bindingDir, { recursive: true, mode: 0o700 });
    ctx.on('session/event', (session: { id: string }, event: SessionEvent) => {
      this.owners.get(session.id)?.observe(session.id, event);
    });
    ctx.on('agent/error', ({ agent, error }: { agent: DshAgent; error: Error }) => {
      this.owners.get(agent.id)?.failed(agent.id, error);
    });
    ctx.on('agent/status', ({ agent, status }: { agent: DshAgent; status: string }) => {
      this.owners.get(agent.id)?.working(agent.id, status === 'running');
    });
    ctx.on('agent/created', async ({ agent }: { agent: DshAgent }) => {
      const { parentSession, origin } = agent.session.header;
      const parent = parentSession === undefined ? undefined : this.owners.get(parentSession);
      if (!parent) {
        if (origin === 'subagent') throw new Error('Unknown OVSA subagent owner');
        return;
      }
      if (ctx.agentPresets.presetForSession(agent.session) !== presetId('worker')) {
        throw new Error('OVSA subagents require the worker preset');
      }
      await parent.decorate(agent);
    });
  }

  bindingFile(id: string): string {
    return path.join(this.bindingDir, `${digest(id)}.json`);
  }

  binding(id: string): Binding {
    try {
      return JSON.parse(fs.readFileSync(this.bindingFile(id), 'utf8'));
    } catch {
      throw sessionLost(`session "${id}" does not exist in the OVSA host registry`);
    }
  }
}

export class HostedSession {
  private readonly host: SessionHost;
  private readonly spec: SessionSpec;
  private readonly emit: (sessionId: string, event: HostEvent) => void;
  private readonly abort = new AbortController();
  private readonly actions: ActionClient;
  private closed = false;
  private handle: AgentHandle | null = null;
  private sessionId: string | null = null;
  private creating: Promise<unknown> | null = null;
  private releasing: Promise<void> | null = null;
  private failure: Error | null = null;
  private ending: string | null = null;
  // Task inputs are claimed one pull at a time, and no more once the owner has
  // been told the session is through.
  private pulling: Promise<boolean> = Promise.resolve(false);
  private settled = false;
  private consecutiveToolErrors = 0;
  private toolErrorAbort: Error | null = null;

  constructor({ host, spec, emit }: { host: SessionHost; spec: SessionSpec; emit: (sessionId: string, event: HostEvent) => void }) {
    this.host = host;
    this.spec = spec;
    this.emit = emit;
    this.actions = new ActionClient({ socketPath: spec.socketPath, authority: spec.authority, signal: this.abort.signal });
  }

  /** The session's agent; `sessionId`, when the caller names one, must be this session's. */
  agent(sessionId?: string): DshAgent {
    this.assertLive();
    if (sessionId !== undefined && sessionId !== this.sessionId) throw invalid('Session ownership mismatch');
    if (!this.handle) throw invalid('Session not opened');
    return this.handle.agent;
  }

  // ---- opening ---------------------------------------------------------------

  async open(id: string, selection: ModelSelection): Promise<void> {
    await this.enter(id, async (setup) => {
      return this.bound(id, () => this.host.ctx.agents.create({
        sessionId: id, meta: { cwd: this.spec.cwd, agentPreset: presetId(this.spec.preset) }, agentOptions: selection, setup,
      }));
    }, selection);
  }

  async resume(id: string, selection: ModelSelection): Promise<void> {
    const { ctx } = this.host;
    await this.enter(id, async (setup) => {
      if (JSON.stringify(this.host.binding(id)) !== JSON.stringify(bindingOf(this.spec))) {
        throw sessionLost('Session owner, role, directory or policy changed');
      }
      try {
        return await ctx.agents.resume({ resumeSessionId: id, agentOptions: selection, setup: async (agentCtx: any, agent: DshAgent) => {
          if (ctx.agentPresets.presetForSession(agent.session) !== presetId(this.spec.preset)) throw sessionLost('Stored role preset mismatch');
          await setup(agentCtx, agent);
        } });
      } catch (error: any) {
        throw error?.name === 'SessionPersistenceNotFoundError' ? sessionLost(error.message) : error;
      }
    }, selection);
  }

  // A new session that starts from a copy of another one's completed turns.
  // These are the calls SessionController.forkSession makes; it keeps the
  // child's handle to itself, so a session it forks could not be released, or
  // resumed later, while this host lives.
  async fork(id: string, sourceId: string, selection: ModelSelection, maxBytes = Infinity): Promise<void> {
    const { ctx } = this.host;
    const unavailable = (why: string) => new ProtocolError(-32603, `session "${sourceId}" ${why}`, { code: 'FORK_UNAVAILABLE' });
    const source = this.host.binding(sourceId);
    const own = bindingOf(this.spec);
    if (source.role !== own.role || source.policy !== own.policy) throw unavailable('has another role or policy');
    // Reading a session loads all of it into the host every session shares. The
    // stored log is compressed: past the bound as it is, it is past it unpacked.
    const stored = await ctx.get('sessionPersistence')?.stat(sourceId, { signal: this.abort.signal });
    if (stored?.sizeBytes > maxBytes) throw unavailable('is too large to fork');
    await this.enter(id, async (setup) => {
      const observed = await requireService(ctx, 'sessionQuery')
        .observeSession(sourceId, { signal: this.abort.signal, projectionMode: 'none' });
      try {
        // A cold read closes an interrupted turn in memory; only what is stored
        // can be forked.
        const events: SessionEvent[] = await observed.data.readEvents(0, observed.persistedEventCount ?? observed.cursor + 1);
        const cut = events.findLast((event) => event.type === 'turn/end');
        if (!cut) throw unavailable('has no completed turn to fork from');
        let bytes = 0;
        for (const event of events) {
          if (event.seq > cut.seq) break;
          bytes += Buffer.byteLength(JSON.stringify(event));
          if (bytes > maxBytes) throw unavailable('is too large to fork');
        }
        return await this.bound(id, async () => {
          const child = await observed.data.fork(id, {
            at: cut.seq, signal: this.abort.signal, meta: { cwd: this.spec.cwd, agentPreset: presetId(this.spec.preset) },
          });
          return ctx.agents.createFromData(child, { agentOptions: selection, setup });
        });
      } finally {
        observed[Symbol.dispose]();
      }
    }, selection);
  }

  // Creates a session under its binding. The binding comes first: a host that
  // dies in between leaves an id that is known to be taken.
  private async bound(id: string, create: () => Promise<AgentHandle>): Promise<AgentHandle> {
    const file = this.host.bindingFile(id);
    try {
      fs.writeFileSync(file, JSON.stringify(bindingOf(this.spec)), { flag: 'wx', mode: 0o600 });
    } catch (error: any) {
      throw error.code === 'EEXIST' ? sessionExists() : error;
    }
    try {
      return await create();
    } catch (error: any) {
      fs.rmSync(file, { force: true });
      throw error?.name === 'SessionAlreadyExistsError' ? sessionExists() : error;
    }
  }

  private async enter(
    id: string,
    create: (setup: (agentCtx: any, agent: DshAgent) => Promise<void>) => Promise<AgentHandle>,
    selection: ModelSelection,
  ): Promise<void> {
    this.assertLive();
    if (typeof id !== 'string' || !id) throw invalid('sessionId must be a non-empty string');
    if (this.sessionId !== null) throw invalid('A connection owns exactly one session');
    this.sessionId = id;
    const creating = (async () => {
      // The last owner of this session may still be letting go of it.
      await this.host.live.get(id)?.releasing;
      this.assertLive();
      if (this.host.live.has(id)) throw invalid('Session already owned by another connection');
      this.host.live.set(id, this);
      this.handle = await create(async (agentCtx, agent) => {
        await this.host.ctx.agentPresets.mount(agentCtx, presetId(this.spec.preset));
        await this.decorate(agent);
        agent.model.select(selection);
      });
      this.assertLive();
    })();
    this.creating = creating;
    try {
      await creating;
    } catch (error) {
      if (!this.closed) {
        await this.handle?.dispose();
        this.forget();
        this.handle = null;
        this.sessionId = null;
      }
      throw error;
    } finally {
      this.creating = null;
    }
  }

  // What SuperAgent adds to an agent of this session, a subagent included.
  async decorate(agent: DshAgent): Promise<void> {
    this.assertLive();
    const { spec, actions, host: { dsh } } = this;
    const subagent = agent.session.header.parentSession !== undefined;
    this.host.owners.set(agent.id, this);
    await agent.ctx.plugin(dsh.skillFilesystem, { includeDefaultRoots: false, customSkillDirs: spec.skillDirs, watch: false }).await();
    agent.ctx.tools.restrict({ allow: (spec.preset === 'worker' ? WORKER_TOOLS : ROUTER_TOOLS)
      .filter((name) => agent.ctx.tools.get(name, dsh.scopeParentOf(agent))) });
    agent.ctx.tools.guard(() => (this.closed ? 'OVSA task authority ended' : undefined));
    // A guard answers at once; asking the daemon does not, so the budget is a
    // pre-execute gate.
    if (spec.enforceRouterBudget) {
      agent.ctx.on('tools/pre-execute', async (call: any, next: () => Promise<unknown>) => {
        const reason = await routerToolDenial(call, { actions, createTaskCall: spec.createTaskCall });
        return reason === null ? next() : { kind: 'deny', reason };
      });
    }
    agent.ctx.systemPrompt.section({ name: 'ovsa-policy', order: 9999, interpolate: false, text: spec.policy });
    // The endpoint lives in this closure: no authority is in the host's
    // environment or its global MCP tree. ActionService checks each call.
    const tools = await actions.tools();
    this.assertLive();
    for (const tool of tools) {
      if (subagent && spec.subagentWithheldTools.includes(tool.name)) continue;
      agent.ctx.tools.register({
        ...dsh.createMcpToolDefinition(agent.ctx, {
          name: `mcp__personal_agent__${tool.name}`, rawName: tool.name,
          description: tool.description, inputSchema: tool.inputSchema,
          call: async (args: unknown, execution: { signal: AbortSignal }) => {
            this.assertLive();
            try {
              const { text, images = [] } = await actions.call(tool.name, args, execution.signal);
              return { content: [{ type: 'text', text }, ...images] };
            } catch (error) {
              return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
            }
          },
        }),
        // DSH enforces a deadline only for a tool that declares one, and
        // createMcpToolDefinition leaves the field to its caller. The budget is
        // the tool's own, published with the tool surface.
        ...(tool.timeoutMs === undefined ? {} : { timeoutMs: tool.timeoutMs }),
      });
    }
    this.host.ctx.get('permissionPresets')?.set(agent.session, 'danger-full-access');
  }

  // ---- the session's work ----------------------------------------------------

  steer(contentBlocks: unknown, sessionId?: string): { messageId: string } {
    if (!Array.isArray(contentBlocks) || contentBlocks.length === 0) {
      throw invalid('session/steer requires a non-empty contentBlocks array');
    }
    if (contentBlocks.some((block) => block?.type !== 'text' || typeof block.text !== 'string')) {
      throw invalid('session/steer accepts text content blocks only');
    }
    const agent = this.agent(sessionId);
    const message = this.host.dsh.createUserMessage({ content: contentBlocks, source: { kind: 'user' } });
    this.settled = false;
    agent.steer(message);
    return { messageId: message.id };
  }

  cancel(keepInbox: unknown = false, sessionId?: string): { cancelled: boolean } {
    if (typeof keepInbox !== 'boolean') throw invalid('session/cancel keepInbox must be a boolean');
    const agent = this.agent(sessionId);
    // Agent.cancel returns nothing: `cancelled` is whether work was live.
    const cancelled = agent.status === 'running';
    agent.cancel({ kind: 'user' }, { keepInbox });
    return { cancelled };
  }

  // Resolves when the whole agent tree is idle: background subagents have
  // reported, and what arrived meanwhile has been worked on.
  async wait(sessionId?: string): Promise<void> {
    const agent = this.agent(sessionId);
    for (;;) {
      this.assertLive();
      await agent.whenIdle();
      const { seq } = agent.session;
      const busy = await this.host.ctx.get('subagents')?.waitForTreeWork(agent);
      // A task input that came too late to join the turn keeps the run going,
      // unless the run failed: then the task's next turn takes it.
      if (this.spec.role === 'worker' && this.ending === 'completed') await this.checkInputs();
      else await this.pulling;
      this.assertLive();
      if (busy || agent.status !== 'idle' || agent.session.seq !== seq) continue;
      if (this.toolErrorAbort) throw this.toolErrorAbort;
      if (this.failure && !this.ending) throw this.failure;
      this.settled = true;
      return;
    }
  }

  // Bring what was routed to a worker's task into its running turn. The daemon
  // asks when it has something; a line is claimed once (task_check).
  checkInputs(): Promise<boolean> {
    this.pulling = this.pulling.then(async () => {
      if (this.closed || this.settled || !this.handle || this.spec.role !== 'worker') return false;
      let result;
      try { result = await this.actions.call('task_check', {}); } catch { return false; }
      if (!result?.data?.count || this.closed) return false;
      this.steer([{ type: 'text', text: `[task input] ${result.text}\nHandle what changes or answers your task; hand back with task_handback what does not belong to it.` }]);
      return true;
    }).catch(() => false);
    return this.pulling;
  }

  // The last of what was said, oldest first, within `maxBytes`.
  async transcript(maxBytes = TRANSCRIPT_MAX_BYTES): Promise<{ entries: TranscriptEntry[] }> {
    const { id } = this.agent();
    const limit = Math.min(maxBytes, TRANSCRIPT_MAX_BYTES);
    const observed = await requireService(this.host.ctx, 'sessionQuery')
      .observeSession(id, { signal: this.abort.signal, projectionMode: 'none' });
    try {
      const entries: TranscriptEntry[] = [];
      let bytes = 0;
      const collect = (events: readonly SessionEvent[]): boolean => {
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const batch = transcriptEntries(events[index]);
          bytes += batch.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(batch));
          if (bytes > limit) return true;
          entries.push(...batch.reverse());
        }
        return false;
      };
      const total = typeof observed.data?.seq === 'number'
        ? observed.data.seq
        : typeof observed.cursor === 'number'
          ? observed.cursor + 1
          : null;
      if (total === null) {
        const events: SessionEvent[] = await observed.data.readEvents();
        collect(events);
      } else {
        let to = total;
        while (to > 0) {
          const from = Math.max(0, to - TRANSCRIPT_PAGE_EVENTS);
          const events: SessionEvent[] = await observed.data.readEvents(from, to);
          if (collect(events)) break;
          to = from;
        }
      }
      return { entries: entries.reverse() };
    } finally {
      observed[Symbol.dispose]();
    }
  }

  // ---- what DSH reports ------------------------------------------------------

  observe(id: string, event: SessionEvent): void {
    if (this.closed || this.sessionId === null) return;
    // Of a subagent, its owner hears only what it cost.
    if (id !== this.sessionId) {
      const usage = eventUsage(event);
      if (usage) this.emit(this.sessionId, usage);
      return;
    }
    if (event.type === 'user/message') {
      this.failure = null; this.ending = null; this.consecutiveToolErrors = 0; this.toolErrorAbort = null;
    }
    if (event.type === 'tool/result' && this.spec.role === 'worker') {
      const message = event.data?.message ?? {};
      const failed = message.isError === true || Boolean(event.data?.error);
      if (failed) {
        this.consecutiveToolErrors += 1;
        if (this.consecutiveToolErrors >= MAX_CONSECUTIVE_TOOL_ERRORS && !this.toolErrorAbort && this.handle) {
          const toolName = message.toolName || message.name || 'tool';
          this.toolErrorAbort = new Error(`Worker aborted after ${this.consecutiveToolErrors} consecutive failed tool calls (last: ${toolName})`);
          try { this.handle.agent.cancel({ kind: 'user' }, { keepInbox: false }); } catch {}
        }
      } else {
        this.consecutiveToolErrors = 0;
      }
    }
    if (event.type === 'turn/end') this.ending = event.data?.reason?.kind ?? 'unknown';
    for (const translated of translateEvent(event)) this.emit(id, translated);
  }

  failed(id: string, error: Error): void {
    if (id === this.sessionId) this.failure = error;
  }

  working(id: string, active: boolean): void {
    if (!this.closed && id === this.sessionId) this.emit(id, { type: 'working', active });
  }

  // ---- the end ---------------------------------------------------------------

  release(): Promise<void> {
    this.releasing ??= (async () => {
      this.closed = true;
      this.abort.abort(new Error('OVSA connection closed'));
      // Creation may still be waiting for a preset to mount. Release that
      // handle before admitting a replacement owner for this session.
      await this.creating?.catch(() => {});
      try {
        if (this.handle) {
          try { await this.host.ctx.get('subagents')?.drainDescendants([this.handle.agent]); }
          finally { await this.handle.dispose(); }
        }
      } finally {
        this.forget();
      }
    })();
    return this.releasing;
  }

  private forget(): void {
    for (const [id, owner] of this.host.owners) if (owner === this) this.host.owners.delete(id);
    if (this.sessionId !== null && this.host.live.get(this.sessionId) === this) this.host.live.delete(this.sessionId);
  }

  private assertLive(): void {
    if (this.closed) throw new Error('DSH connection closed');
  }
}
