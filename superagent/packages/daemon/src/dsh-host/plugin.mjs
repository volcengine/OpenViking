// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { DshBridgeFramer } from '../dsh-bridge/framer.mjs';
import { createBridgeHandlers, bridgeErrorFrame } from '../dsh-bridge/handlers.mjs';
import { createMcpHandler } from '../actions/mcp.mjs';
import { DSH_BRIDGE_DAEMON_METHODS } from '../dsh-runtime.mjs';
import { continuationText, pendingInputText, repairedOpenTurn } from './resume.mjs';
import { rolePreset, ROUTER_TOOLS, WORKER_TOOLS } from './presets.mjs';

const requireDsh = createRequire(fs.realpathSync(process.argv[1]));
const requireSdk = createRequire(requireDsh.resolve('@deepseek-ai/dsh-sdk-app/package.json'));
const { createUserMessage } = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-llm')));
const { scopeParentOf } = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-scope')));
const { createMcpToolDefinition } = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-mcp-client')));
const skillPlugin = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-skill-filesystem')));
export const name = 'ovsa-shared-host';
export const inject = ['agents', 'agentPresets', 'llm', 'loader', 'skills'];

// This private stdio connection belongs to OVSA's host manager. Role, policy,
// working directory and authority are never accepted from a model tool call.
export function apply(ctx, config) {
  const channels = new Map();
  const owners = new Map();
  const handles = new Map();
  const handlers = createBridgeHandlers({ ctx, agents: ctx.agents, createUserMessage });
  fs.mkdirSync(config.bindingDir, { recursive: true, mode: 0o700 });
  const send = (channel, frame) => process.stdout.write(`${JSON.stringify({ channel, frame })}\n`);
  const emit = (channel, method, params) => send(channel, { jsonrpc: '2.0', method, params });
  const assertLive = rec => { if (rec.closed) throw new Error('DSH channel revoked'); };
  const bindingFile = id => path.join(config.bindingDir, `${createHash('sha256').update(id).digest('hex')}.json`);
  const signature = spec => ({ role: spec.role, owner: spec.owner, cwd: path.resolve(spec.cwd), policy: createHash('sha256').update(spec.policy).digest('hex') });

  async function decorate(agent, rec) {
    assertLive(rec);
    owners.set(agent.id, rec);
    await agent.ctx.plugin(skillPlugin, { includeDefaultRoots: false, customSkillDirs: rec.spec.skillDirs, watch: false }).await();
    agent.ctx.tools.restrict({ allow: (rec.spec.role === 'worker' ? WORKER_TOOLS : ROUTER_TOOLS)
      .filter(name => agent.ctx.tools.get(name, scopeParentOf(agent))) });
    agent.ctx.tools.guard(() => rec.closed ? 'OVSA task authority ended' : undefined);
    agent.ctx.systemPrompt.section({ name: 'ovsa-policy', order: 9999, interpolate: false, text: rec.spec.policy });
    // Session-local endpoint closure: no router token in inherited host env or
    // the global MCP tree. ActionService still checks each individual call.
    const endpoint = { socketPath: rec.spec.socketPath, authority: rec.spec.authority, client: 'dsh-host' };
    const handle = createMcpHandler(endpoint, { readOnly: Boolean(agent.session.header.parentSession) });
    const { result: { tools } } = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { signal: AbortSignal.any([rec.abort.signal, AbortSignal.timeout(30000)]) });
    assertLive(rec);
    for (const tool of tools) agent.ctx.tools.register(createMcpToolDefinition(agent.ctx, {
      name: `mcp__personal_agent__${tool.name}`, rawName: tool.name,
      description: tool.description, inputSchema: tool.inputSchema,
      call: async (args, execution) => {
        assertLive(rec);
        const response = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: tool.name, arguments: args } }, { signal: AbortSignal.any([execution.signal, rec.abort.signal]) });
        return response.result;
      },
    }));
    const permissions = ctx.get('permissionPresets');
    permissions?.set(agent.session, 'danger-full-access');
  }

  function release(rec) {
    if (rec.releasing) return rec.releasing;
    rec.closed = true; rec.abort.abort(new Error('OVSA channel closed'));
    rec.releasing = (async () => {
      // Creation may still be waiting for a preset to mount. Release that
      // handle before admitting a replacement owner for this session.
      await rec.creating?.catch(() => {});
      try {
        if (rec.handle) {
          try { await ctx.get('subagents')?.drainDescendants([rec.handle.agent]); }
          finally { await rec.handle.dispose(); }
        }
      } finally {
        for (const [id, owner] of owners) if (owner === rec) owners.delete(id);
        if (rec.sessionId && handles.get(rec.sessionId) === rec) handles.delete(rec.sessionId);
        channels.delete(rec.id);
      }
    })();
    return rec.releasing;
  }

  // A resumed session that was left inside a turn goes on by itself, because
  // nobody else will: the run that owned that turn is gone. What the session
  // still had queued for that turn is taken out of the inbox first, so nothing
  // that was waiting days ago runs on its own, without the message it answered.
  async function continueRepairedTurn(rec) {
    let repaired = false;
    try {
      repaired = await repairedOpenTurn(ctx.get('sessionQuery'), rec.sessionId);
    } catch {
      // Reading history must never cost the session: without the marker the
      // channel sends its own prompt, which is what it did before this existed.
      return false;
    }
    if (!repaired) return false;
    const agent = rec.handle.agent;
    // Input still waiting in the durable inbox was written before the session
    // was lost and never read by the transcript: what the turn was killed
    // between taking it and answering. It belongs to the turn the daemon has
    // already reported failed, so it is dropped: a conversation's next prompt
    // reads the journal again, and a task's own input is in its record.
    const pending = pendingInputText([...agent.inbox.nextStep, ...agent.inbox.nextTurn]);
    agent.inbox.clear();
    // What is left is whether this run still says anything: a task run that
    // carries input the lost turn never had says it in its prompt, which the
    // channel sends; one that carries nothing continues the repaired turn.
    const text = continuationText({ kind: rec.spec.kind, pending, continues: rec.spec.resumeContinuation !== false });
    if (!text) return false;
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
    return true;
  }

  async function open(rec, id, resume = false) {
    assertLive(rec);
    if (rec.handle) { if (rec.sessionId !== id) throw new Error('A channel owns exactly one session'); return rec.handle.agent; }
    if (rec.creating) { await rec.creating; assertLive(rec); if (rec.sessionId !== id) throw new Error('Session mismatch'); return rec.handle.agent; }
    if (handles.get(id)?.releasing) await handles.get(id).releasing;
    assertLive(rec);
    if (handles.has(id)) throw new Error('Session already owned by another channel');
    rec.sessionId = id;
    handles.set(id, rec);
    rec.creating = (async () => {
      const file = bindingFile(id);
      const expected = signature(rec.spec);
      if (resume) {
        let previous; try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`session "${id}" does not exist in the OVSA host registry`); }
        if (JSON.stringify(previous) !== JSON.stringify(expected)) throw new Error('Session owner, role, directory or policy changed');
      } else if (fs.existsSync(file)) throw new Error('Session identity already exists');
      const setup = async (agentCtx, agent) => {
        await ctx.agentPresets.mount(agentCtx, `ovsa-${rec.spec.role}`);
        if (resume && ctx.agentPresets.presetForSession(agent.session) !== `ovsa-${rec.spec.role}`) throw new Error('Stored role preset mismatch');
        await decorate(agent, rec);
        agent.model.select(rec.selection);
      };
      rec.handle = await (resume ? ctx.agents.resume({ resumeSessionId: id, agentOptions: rec.selection, setup })
        : ctx.agents.create({ sessionId: id, meta: { cwd: rec.spec.cwd, agentPreset: `ovsa-${rec.spec.role}` }, agentOptions: rec.selection, setup }));
      if (!resume) fs.writeFileSync(file, JSON.stringify(expected), { flag: 'wx', mode: 0o600 });
      else rec.resumedInterrupted = await continueRepairedTurn(rec);
      assertLive(rec);
      return rec.handle.agent;
    })();
    try { return await rec.creating; }
    catch (error) { if (rec.handle) await rec.handle.dispose(); handles.delete(id); rec.handle = null; rec.sessionId = null; throw error; }
    finally { rec.creating = null; }
  }

  async function wait(rec) {
    const agent = rec.handle?.agent;
    if (!agent) throw new Error('Session not opened');
    while (true) {
      assertLive(rec);
      await agent.whenIdle();
      const seq = agent.session.seq;
      const children = await ctx.get('subagents')?.waitForTreeWork(agent);
      assertLive(rec);
      if (!children && agent.status === 'idle' && agent.session.seq === seq) {
        if (rec.failure && !rec.terminal) throw rec.failure;
        return {};
      }
    }
  }

  async function request(rec, frame) {
    const { method, params = {} } = frame;
    assertLive(rec);
    if (method === 'channel/close') { await release(rec); return {}; }
    if (method === 'superagent/hello') return { ...await handlers[method](params), methods: [...DSH_BRIDGE_DAEMON_METHODS] };
    if (method === 'initialize') { rec.selection = { provider: params.provider, model: params.model, ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}) }; return {}; }
    if (method === 'session/working-directory/get') { await open(rec, params.sessionId); return { cwd: rec.spec.cwd }; }
    if (method === 'session/resume') { await open(rec, params.sessionId, true); return { interrupted: rec.resumedInterrupted === true }; }
    if (method === 'session/wait') { if (params.sessionId !== rec.sessionId) throw new Error('Session ownership mismatch'); return wait(rec); }
    if (params.sessionId !== undefined && params.sessionId !== rec.sessionId) throw new Error('Session ownership mismatch');
    // A logical connection cannot shut down the shared host or write shared
    // settings. Model settings remain owned by the separate control bridge.
    if (!['superagent/hello', 'superagent/llm/models', 'superagent/llm/model/info',
      'superagent/session/model/select', 'session/steer', 'session/cancel'].includes(method)) throw new Error(`Unsupported host method: ${method}`);
    return handlers[method](params);
  }

  ctx.on('session/event', (session, event) => {
    const rec = owners.get(session.id);
    if (!rec || rec.closed) return;
    if (session.id === rec.sessionId) {
      if (event.type === 'user/message') { rec.failure = null; rec.terminal = null; }
      if (event.type === 'turn/end') rec.terminal = event.data?.reason;
    }
    emit(rec.id, 'session.event', { sessionId: session.id, event });
  });
  ctx.on('agent/error', ({ agent, error }) => { const rec = owners.get(agent.id); if (rec && agent.id === rec.sessionId) rec.failure = error; });
  ctx.on('agent/status', ({ agent, status }) => { const rec = owners.get(agent.id); if (rec && !rec.closed) emit(rec.id, 'session.status', { sessionId: agent.id, status }); });
  ctx.on('agent/created', async ({ agent }) => {
    const parent = owners.get(agent.session.header.parentSession);
    if (agent.session.header.origin === 'subagent' && !parent) throw new Error('Unknown OVSA subagent owner');
    if (parent) {
      if (ctx.agentPresets.presetForSession(agent.session) !== 'ovsa-worker') throw new Error('OVSA subagents require the worker preset');
      await decorate(agent, parent);
    }
  });
  // Retain lineage until channel release: newer DSH can evict a parent and
  // resume a descendant without making that parent resident again.
  // Registry activation audits need the host loader to have settled first.
  const ready = new Promise(resolve => setImmediate(resolve)).then(async () => {
    await ctx.agentPresets.register(rolePreset('router'));
    await ctx.agentPresets.register(rolePreset('worker'));
  });
  ready.catch(error => { console.error('OVSA preset activation failed:', error.message); process.exitCode = 1; process.stdin.destroy(); });
  const framer = new DshBridgeFramer({ onFrame: ({ text }) => {
    let packet; try { packet = JSON.parse(text); } catch { return; }
    void ready.then(async () => {
      if (packet.method === 'bind') {
        if (channels.has(packet.channel) || !['router', 'worker'].includes(packet.params?.role)) throw new Error('Invalid channel binding');
        const rec = { id: packet.channel, spec: packet.params, closed: false, abort: new AbortController() };
        channels.set(rec.id, rec); emit(rec.id, 'host/bound', { pid: process.pid }); return;
      }
      const rec = channels.get(packet.channel);
      if (!rec) return;
      if (packet.method === 'release') { await release(rec); return; }
      const frame = packet.frame;
      if (!frame || frame.id === undefined) return;
      try { send(rec.id, { jsonrpc: '2.0', id: frame.id, result: await request(rec, frame) }); }
      catch (error) { send(rec.id, { jsonrpc: '2.0', id: frame.id, error: bridgeErrorFrame(error) }); }
    }).catch(error => { if (packet.frame?.id !== undefined) send(packet.channel, { id: packet.frame.id, error: bridgeErrorFrame(error) }); });
  }, onOversized: () => process.stdin.destroy() });
  process.stdin.on('data', chunk => framer.push(chunk));
  let ending = false;
  const end = () => {
    if (ending) return; ending = true;
    const deadline = setTimeout(() => process.exit(1), 3000);
    Promise.allSettled([...channels.values()].map(release)).finally(() => { clearTimeout(deadline); process.exit(0); });
  };
  process.stdin.once('end', end); process.stdin.once('close', end);
  process.once('SIGTERM', end);
}
