// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { dshInvocation } from '../../../../../managed-dsh.cjs';
import { readSelection, selectionFor, settingsFile, revision } from '../../dsh-host/plugin-settings.mjs';
import { dshHost } from '../../dsh-host/manager.mjs';
import { randomUUID } from 'node:crypto';
import { agentToolEnv } from '../../actions/api.mjs';
import { agentCliCommands } from '../../agent-clis.mjs';
import { dshHostHome } from '../../dsh-config.mjs';
import {
  assertDshNodeVersion, assertSupportedDshVersion, bridgeHelloSupports,
  DSH_BRIDGE_DAEMON_METHODS, DSH_DEFAULT_MODEL, DSH_EFFORTS,
  dshProfilePatchHash, dshVersionText, parseDshModel,
  retryDshNotReady, sanitizeDshEnv,
} from '../../dsh-runtime.mjs';
import { compatibleModelEffort } from '../../runtime-catalog.mjs';
import { turnFailure } from '../../runtime-input.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

const number = value => Number.isFinite(value) ? value : 0;
const live = (link, current) => link === current && !current.peer.closed;
const selection = (model, effort) => ({ ...parseDshModel(model), ...(effort ? { reasoningEffort: effort } : {}) });

// The host plugin exposes the session protocol over a logical channel.
// This driver owns only protocol frames and their meaning;
// Engine owns input queues, receipts, policy, session ledger and reconnect.
export function createDshDriver({ config, logger, host, timeouts, probe }) {
  let link;
  let version = '';
  const homeDir = dshHostHome(process.env);
  const home = { dataDir: config.dataDir, dshHomeMode: config.dshHomeMode, homeDir };
  const environment = authorityToken => sanitizeDshEnv(process.env, {
    ...home, profile: config.connectors?.includes('lark') ? config.profile : '',
    actions: authorityToken ? agentToolEnv(config, authorityToken) : null,
    cliBins: agentCliCommands(config).map(({ bin }) => bin),
  });
  const request = (attached, method, params, timeout = timeouts.controlTimeoutMs) =>
    retryDshNotReady(() => attached.peer.request(method, params, timeout));

  function observed(turn, entry) {
    if (entry.observed || !entry.id || !turn.seen.has(entry.id)) return;
    entry.observed = true;
    if (entry.primary) turn.handle.acknowledged();
    else entry.handle.taken();
  }

  function onMessage(attached, frame) {
    if (!live(link, attached)) return;
    if (frame.id !== undefined) {
      host.interactionDeclined(frame.method);
      attached.peer.respond(frame.id, frame.method === 'approval/request'
        ? { result: { outcome: 'rejected' } }
        : { error: { code: -32601, message: 'Unsupported unattended request' } });
      return;
    }
    if (frame.params?.sessionId !== attached.sessionId) return;
    const turn = attached.turn;
    if (!turn) return;
    if (frame.method === 'session.status') {
      host.modelWorking(frame.params.status === 'running');
      return;
    }
    if (frame.method !== 'session.event') return;
    const { type, data = {} } = frame.params.event ?? {};
    if (type === 'user/message') {
      turn.seen.add(data.id);
      for (const entry of turn.entries) observed(turn, entry);
    } else if (type === 'assistant/message') {
      for (const block of data.message?.content ?? []) {
        if (block.type === 'text') host.note(block.text || '');
        else if (block.type === 'reasoning') host.thinking(block.text || '');
      }
      if (data.usage) {
        const counts = turn.usage;
        counts.inputTokens += number(data.usage.inputTokens) + number(data.usage.cacheReadTokens);
        counts.cachedInputTokens += number(data.usage.cacheReadTokens);
        counts.outputTokens += number(data.usage.outputTokens);
        counts.reasoningTokens += number(data.usage.reasoningTokens);
        host.usage(counts);
      }
    } else if (type === 'tool/call') {
      host.modelWorking(false);
      let input;
      try { input = JSON.parse(data.arguments); } catch { input = data.arguments; }
      const parts = /^mcp__(.*?)__(.+)$/.exec(data.name ?? '');
      host.toolCalled({ id: data.callId, name: parts?.[2] ?? data.name, server: parts?.[1], input });
    } else if (type === 'tool/result') {
      const message = data.message ?? {};
      host.toolEnded({ id: message.toolCallId, failed: message.isError === true || Boolean(data.error),
        output: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n') });
      host.modelWorking(true);
    } else if (type === 'turn/end' && data.reason?.kind !== 'forked') turn.reason = data.reason;
  }

  function outcome(turn) {
    const reason = turn.reason;
    if (reason?.kind === 'completed' || reason?.kind === 'max-tokens') return {};
    const detail = reason?.error;
    const error = new Error(detail?.message || detail?.reason || `dsh turn ended: ${reason?.kind || 'missing terminal event'}`);
    error.failure = turnFailure({ status: detail?.status, code: detail?.code });
    return { error };
  }

  async function settle(attached, turn) {
    let unobserved = 0;
    while (live(link, attached) && attached.turn === turn) {
      const revision = turn.entries.length;
      try {
        // Idle is over the complete agent tree, not one turn/end event. It
        // covers child jobs and a steer accepted while the previous wait ran.
        await attached.peer.request('session/wait', { sessionId: attached.sessionId }, Infinity);
        await Promise.all(turn.entries.map(entry => entry.sent));
        if (!live(link, attached) || attached.turn !== turn) return;
        if (revision !== turn.entries.length) continue;
        const unknown = turn.entries.filter(entry => !entry.observed);
        if (unknown.length && !turn.cancelled) {
          if (++unobserved < 3) continue;
          // Never replay input the SDK accepted but did not report consuming.
          host.fatal(new Error('dsh did not confirm consumption of accepted input'));
          return;
        }
        attached.turn = null;
        turn.handle.ended(outcome(turn));
        return;
      } catch (error) {
        if (live(link, attached) && attached.turn === turn) host.fatal(error);
        return;
      }
    }
  }

  function send(attached, turn, body, handle, primary) {
    const params = { sessionId: attached.sessionId, contentBlocks: [{ type: 'text', text: body }] };
    if (Buffer.byteLength(JSON.stringify(params)) + 128 > 16_000_000) {
      const error = new Error('dsh input exceeds the 16000000-byte SDK frame limit');
      if (primary) { attached.turn = null; handle.ended({ error, refused: true }); }
      else handle.dropped(error);
      return;
    }
    const entry = { handle, primary, id: null, observed: false };
    turn.entries.push(entry);
    entry.sent = attached.peer.request('session/steer', params).then(result => {
      if (!live(link, attached) || attached.turn !== turn) return;
      if (!result?.messageId) throw new Error('dsh steer returned no messageId');
      entry.id = result.messageId;
      observed(turn, entry);
    }).catch(error => {
      // A lost ACK is not a refusal. The engine kills this connection and
      // fails its live inputs; it must not resend them in the same session.
      if (live(link, attached) && attached.turn === turn) host.fatal(error);
    });
  }

  async function select(attached, model, effort, timeout = timeouts.controlTimeoutMs) {
    let result;
    try {
      result = await request(attached, 'superagent/session/model/select', {
        sessionId: attached.sessionId, ...selection(model || attached.model, effort),
      }, timeout);
    } catch (error) {
      // A lost select reply leaves the native route unknown. Never run input
      // under the old bookkeeping; reconnect must confirm it first.
      if (!Number.isSafeInteger(error.code) && live(link, attached)) host.fatal(error);
      throw modelSetupError(error);
    }
    attached.model = result?.provider && result?.model ? `${result.provider}/${result.model}` : model || attached.model;
    attached.effort = effort || '';
    return { model: attached.model, effort: attached.effort };
  }

  function modelSetupError(error) {
    const instance = config.instanceId ? ` --instance ${JSON.stringify(config.instanceId)}` : '';
    error.message += `; check the instance DSH route and credentials with ovsa dsh model list${instance} or ovsa dsh model${instance}. No alternate provider was selected.`;
    return error;
  }

  const pluginHash = () => revision(selectionFor(readSelection(settingsFile(config.dataDir)), config.scheduler === 'legacy' ? 'defaults' : 'router'));
  const dirty = () => Boolean(link && (link.profileHash !== dshProfilePatchHash(home) || link.pluginHash !== pluginHash()));
  return {
    id: 'dsh', policyVersion: 'dsh-shared-host-v1', clearsEffort: true, needsReload: dirty,
    async preflight() {
      assertDshNodeVersion();
      const invocation = dshInvocation(config.dshBin || 'dsh', ['--version']);
      const answer = await probe(invocation.command, invocation.args, environment());
      version = dshVersionText(answer.stdout, answer.stderr);
      if (version) assertSupportedDshVersion(version);
      await dshHost(config).prepare();
    },
    launch({ dir, systemPrompt, authorityToken, model, effort }) {
      link.requested = { model: model || DSH_DEFAULT_MODEL, effort };
      link.profileHash = dshProfilePatchHash(home);
      link.pluginHash = pluginHash();
      return dshHost(config).issue({
        role: config.scheduler === 'legacy' ? 'worker' : 'router', owner: 'router',
        routerConstraints: config.scheduler === 'workers',
        policy: systemPrompt, cwd: config.workspace,
        socketPath: config.actionSocketPath, authority: authorityToken,
      }, dir, false, timeouts.startTimeoutMs);
    },
    attach(io) {
      const attached = { sessionId: null, turn: null, model: '', effort: '' };
      attached.peer = new JsonRpcPeer({ ...io, label: 'dsh', logger, idPrefix: 'dsh',
        maxFrameBytes: 16_000_000, defaultTimeoutMs: timeouts.controlTimeoutMs,
        onMessage: frame => onMessage(attached, frame), onOverflow: error => host.fatal(error) });
      link = attached;
    },
    receive(chunk) { link?.peer.read(chunk); },
    detach(error) { const attached = link; link = null; attached?.peer.close(error); },
    async connect() {
      const attached = link;
      const { model } = attached.requested;
      let { effort } = attached.requested;
      // The first frames wait for the host to start, so they get the startup
      // budget rather than the shorter control timeout: a cold DSH host on a
      // busy machine takes far longer than an established session would.
      const hello = await request(attached, 'superagent/hello', {}, timeouts.startTimeoutMs);
      if (!bridgeHelloSupports(hello, DSH_BRIDGE_DAEMON_METHODS)) throw new Error('incompatible DSH SDK bridge');
      try {
        const info = await request(attached, 'superagent/llm/model/info', parseDshModel(model), timeouts.startTimeoutMs);
        const entry = { id: model, isDefault: true, effortsKnown: true,
          efforts: (info?.reasoning?.efforts ?? []).map(item => item.id).filter(id => DSH_EFFORTS.includes(id)) };
        attached.models = [entry];
        effort = compatibleModelEffort(entry, effort) ?? '';
      } catch (error) {
        logger.warn('dsh_initial_model_info_failed', { model, error: error.message });
      }
      try {
        await attached.peer.request('initialize', { cwd: config.workspace, ...selection(model, effort), approvalRequests: true }, timeouts.startTimeoutMs);
      } catch (error) { throw modelSetupError(error); }
      attached.model = model;
      attached.effort = effort || '';
      // On a fresh home the launcher creates its profile before initialize.
      // No settings existed to race with in that case; do not restart it again.
      if (attached.profileHash === null) attached.profileHash = dshProfilePatchHash(home);
      return { version, steer: true };
    },
    async open() {
      const attached = link;
      attached.sessionId = randomUUID();
      await request(attached, 'session/working-directory/get', { sessionId: attached.sessionId }, timeouts.startTimeoutMs);
      return { sessionId: attached.sessionId, model: attached.model, effort: attached.effort, models: attached.models };
    },
    async resume(sessionId, params) {
      const attached = link;
      await request(attached, 'session/resume', { sessionId }, timeouts.startTimeoutMs);
      attached.sessionId = sessionId;
      const selected = await select(attached, params.model || attached.model, attached.effort, timeouts.startTimeoutMs);
      return { sessionId, ...selected, models: attached.models, empty: false };
    },
    async applySettings({ model, effort }) {
      if (dirty()) return null; // Engine relaunches at an idle boundary.
      return select(link, model, effort);
    },
    async listModels() {
      const attached = link;
      const result = await request(attached, 'superagent/llm/models', {}, 90_000);
      const models = (result?.providers ?? []).flatMap(provider => (provider.models ?? []).map(model => ({
        id: `${provider.provider}/${model.id}`, displayName: model.name || model.id,
        isDefault: `${provider.provider}/${model.id}` === attached.model,
        input: model.inputModalities ?? undefined, effortsKnown: false, efforts: [],
      })));
      // Native capability metadata, not a static guess. Bound concurrency so
      // a large catalogue cannot flood the SDK with hundreds of requests.
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, models.length) }, async () => {
        while (next < models.length) {
          const entry = models[next++];
          try {
            const info = await request(attached, 'superagent/llm/model/info', parseDshModel(entry.id), 15_000);
            entry.efforts = (info?.reasoning?.efforts ?? []).map(item => item.id).filter(id => DSH_EFFORTS.includes(id));
            entry.effortsKnown = true;
          } catch (error) { logger.warn('dsh_model_info_failed', { model: entry.id, error: error.message }); }
        }
      }));
      return models;
    },
    prompt(body, handle) {
      const attached = link;
      const turn = { handle, entries: [], seen: new Set(), cancelled: false, reason: null,
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 } };
      attached.turn = turn;
      send(attached, turn, body, handle, true);
      void settle(attached, turn);
    },
    canSteer: () => Boolean(link?.turn && !link.turn.cancelled),
    steer(body, handle) { send(link, link.turn, body, handle, false); },
    async cancel() {
      const attached = link;
      if (!attached?.turn) return;
      attached.turn.cancelled = true;
      await request(attached, 'session/cancel', { sessionId: attached.sessionId, keepInbox: false });
      await attached.peer.request('session/wait', { sessionId: attached.sessionId }, Infinity);
    },
  };
}
