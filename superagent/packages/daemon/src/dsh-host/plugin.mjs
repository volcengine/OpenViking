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
import { installRouterPolicy } from './router-policy.mjs';
import { rolePreset, ROUTER_TOOLS, WORKER_TOOLS } from './presets.mjs';
import { readSelection, selectionFor, configuredPreset, selectedTools } from './plugin-settings.mjs';
import { readWorkerMcp, mountWorkerMcp } from './worker-mcp.mjs';

const requireDsh = createRequire(fs.realpathSync(process.argv[1]));
const requireSdk = createRequire(requireDsh.resolve('@deepseek-ai/dsh-sdk-app/package.json'));
const { createUserMessage } = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-llm')));
const { scopeParentOf } = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-scope')));
const mcpPlugin = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-mcp-client')));
const { createMcpToolDefinition } = mcpPlugin;
const { readPluginInventory } = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-host-plugin-inventory')));
const skillPlugin = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-skill-filesystem')));
export const name = 'ovsa-shared-host';
export const inject = ['agents', 'agentPresets', 'llm', 'loader', 'skills', 'agentTeams', 'permissionPresets'];

// This private stdio connection belongs to OVSA's host manager. Role, policy,
// working directory and authority are never accepted from a model tool call.
export function apply(ctx, config) {
  const workerMcp = readWorkerMcp(config.workerMcpFile);
  const presets = new Map();
  let autoReady;
  async function ensureAutoReview() {
    try { ctx.permissionPresets.resolve('auto'); return; } catch { /* not mounted yet */ }
    autoReady ??= (async () => {
      const plugin = await import(pathToFileURL(requireSdk.resolve('@deepseek-ai/dsh-experimental-auto-review')));
      await ctx.plugin(plugin).await();
      ctx.permissionPresets.resolve('auto');
    })().catch(error => { autoReady = null; throw error; });
    await autoReady;
  }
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
    agent.ctx.tools.restrict({ allow: (rec.spec.role === 'worker' ? selectedTools(WORKER_TOOLS, rec.plugins) : ROUTER_TOOLS)
      .filter(name => agent.ctx.tools.get(name, scopeParentOf(agent))) });
    agent.ctx.tools.guard(() => rec.closed ? 'OVSA task authority ended' : undefined);
    agent.ctx.systemPrompt.section({ name: 'ovsa-policy', order: 9999, interpolate: false, text: rec.spec.policy });
    // Session-local endpoint closure: no router token in inherited host env or
    // the global MCP tree. ActionService still checks each individual call.
    const endpoint = { socketPath: rec.spec.socketPath, authority: rec.spec.authority, client: 'dsh-host' };
    if (rec.spec.role === 'router' && rec.spec.routerConstraints) installRouterPolicy(agent.ctx, endpoint, { signal: rec.abort.signal });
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
    await mountWorkerMcp(agent, rec.spec.role, workerMcp.filter(server => rec.plugins?.[`mcp:${server.serverName}`] !== false), mcpPlugin);
    assertLive(rec);
    const permissions = ctx.get('permissionPresets');
    permissions?.set(agent.session, rec.spec.role === 'worker' && rec.plugins['auto-review'] ? 'auto' : 'danger-full-access');
    // Headless denial is final; never create an unanswered approval prompt.
    ctx.get('approval')?.setPolicy(agent, 'never');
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
        if (rec.preset?.startsWith('ovsa-worker-')) {
          const preset = presets.get(rec.preset);
          presets.delete(rec.preset);
          await preset?.dispose();
        }
      }
    })();
    return rec.releasing;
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
      rec.preset = `ovsa-${rec.spec.role}`;
      rec.plugins = {};
      if (rec.spec.role === 'worker') {
        const task = /^task:(t[0-9]{1,6})$/.exec(rec.spec.owner)?.[1];
        rec.plugins = selectionFor(readSelection(config.pluginSelectionFile), task ?? 'defaults');
        rec.preset = `ovsa-worker-${createHash('sha256').update(rec.spec.owner).digest('hex').slice(0, 24)}`;
        if (rec.plugins['auto-review']) await ensureAutoReview();
        const definition = configuredPreset(rec.preset, rec.plugins);
        const encoded = JSON.stringify(definition);
        const previous = presets.get(rec.preset);
        if (previous?.encoded !== encoded) {
          await previous?.dispose();
          const dispose = await ctx.agentPresets.register(definition);
          presets.set(rec.preset, { encoded, dispose });
        }
      }
      const setup = async (agentCtx, agent) => {
        await ctx.agentPresets.mount(agentCtx, rec.preset);
        if (resume && ![rec.preset, `ovsa-${rec.spec.role}`].includes(ctx.agentPresets.presetForSession(agent.session))) throw new Error('Stored role preset mismatch');
        await decorate(agent, rec);
        agent.model.select(rec.selection);
      };
      rec.handle = await (resume ? ctx.agents.resume({ resumeSessionId: id, agentOptions: rec.selection, setup })
        : ctx.agents.create({ sessionId: id, meta: { cwd: rec.spec.cwd, agentPreset: rec.preset }, agentOptions: rec.selection, setup }));
      await ctx.agentTeams.setEnabled(rec.handle.agent, rec.spec.role === 'worker' && Boolean(rec.plugins['agent-teams']), rec.abort.signal);
      if (!resume) fs.writeFileSync(file, JSON.stringify(expected), { flag: 'wx', mode: 0o600 });
      assertLive(rec);
      return rec.handle.agent;
    })();
    const task = rec.spec.role === 'worker' && /^task:(t[0-9]{1,6})$/.exec(rec.spec.owner)?.[1];
    const recordStatus = state => {
      if (!task) return;
      const file = path.join(path.dirname(config.bindingDir), `plugin-status-${task}.json`);
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ state, plugins: rec.plugins, at: Date.now() }), { mode: 0o600 });
      fs.renameSync(temp, file);
    };
    try { const agent = await rec.creating; recordStatus('loaded'); return agent; }
    catch (error) { try { recordStatus('failed'); } catch { /* preserve the startup error and dispose the agent */ } if (rec.handle) await rec.handle.dispose(); handles.delete(id); rec.handle = null; rec.sessionId = null; throw error; }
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
    if (method === 'session/resume') { await open(rec, params.sessionId, true); return {}; }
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
      if (ctx.agentPresets.presetForSession(agent.session) !== parent.preset) throw new Error('OVSA subagents require the worker preset');
      await decorate(agent, parent);
    }
  });
  // Retain lineage until channel release: newer DSH can evict a parent and
  // resume a descendant without making that parent resident again.
  // Registry activation audits need the host loader to have settled first.
  const ready = new Promise(resolve => setImmediate(resolve)).then(async () => {
    await ctx.agentPresets.register(rolePreset('router', { constrained: Boolean(config.routerConstraints) }));
    await ctx.agentPresets.register(rolePreset('worker'));
  });
  ready.catch(error => { console.error('OVSA preset activation failed:', error.message); process.exitCode = 1; process.stdin.destroy(); });
  const framer = new DshBridgeFramer({ onFrame: ({ text }) => {
    let packet; try { packet = JSON.parse(text); } catch { return; }
    void ready.then(async () => {
      // The outer envelope comes only from the daemon's private stdio pipe.
      // Session sockets can supply inner RPC frames, never these envelopes.
      if (packet.controlId && packet.method === 'plugin/inventory') {
        try {
          const inventory = await readPluginInventory(ctx);
          process.stdout.write(`${JSON.stringify({ controlId: packet.controlId, result: inventory.entries.map(row => ({
            id: row.entryId, module: row.moduleName, enabled: row.enabled, phase: row.fiberPhase,
          })) })}\n`);
        } catch { process.stdout.write(`${JSON.stringify({ controlId: packet.controlId, error: true })}\n`); }
        return;
      }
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
