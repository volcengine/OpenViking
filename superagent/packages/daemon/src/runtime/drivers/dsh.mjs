// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { addInputUsage } from '../usage.mjs';
import { dshInvocation } from '../../../../../managed-dsh.cjs';
import { DSH_MAX_FRAME_BYTES, dshHost } from '../../dsh-host/manager.mjs';
import { randomUUID } from 'node:crypto';
import { agentToolEnv } from '../../actions/api.mjs';
import { agentCliCommands } from '../../agent-clis.mjs';
import { dshHostHome } from '../../dsh-config.mjs';
import {
  assertDshNodeVersion, assertSupportedDshVersion, dshHostSupports, isTestedDshVersion,
  DSH_DEFAULT_MODEL, DSH_EFFORTS, DSH_SESSION_METHODS, DSH_TESTED,
  dshProfilePatchHash, dshVersionText, parseDshModel,
  retryDshNotReady, sanitizeDshEnv,
} from '../../dsh-runtime.mjs';
import { compatibleModelEffort } from '../../runtime-catalog.mjs';
import { turnFailure } from '../../runtime-input.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

const number = value => Number.isFinite(value) ? value : 0;
const live = (link, current) => link === current && !current.peer.closed;
const selection = (model, effort) => ({ ...parseDshModel(model), ...(effort ? { reasoningEffort: effort } : {}) });

const knownEfforts = efforts => (efforts ?? []).filter(id => DSH_EFFORTS.includes(id));

// One session on the instance's DSH host, over a connection of its own. What the
// frames mean is the host plugin's to say (packages/dsh-plugin/src/protocol.ts);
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

  function onMessage(attached, { method, params }) {
    if (!live(link, attached) || method !== 'session/event' || params?.sessionId !== attached.sessionId) return;
    if (params.type === 'compacted') { host.contextCompacted(); return; }
    const { turn } = attached;
    if (!turn) return;
    if (params.type === 'working') host.modelWorking(params.active);
    else if (params.type === 'input') {
      turn.seen.add(params.messageId);
      for (const entry of turn.entries) observed(turn, entry);
    } else if (params.type === 'text') host.note(params.text);
    else if (params.type === 'thinking') host.thinking(params.text);
    else if (params.type === 'usage') {
      const counts = turn.usage;
      addInputUsage(counts, params.usage.inputTokens, params.usage.cacheReadTokens);
      counts.outputTokens += number(params.usage.outputTokens);
      counts.reasoningTokens += number(params.usage.reasoningTokens);
      host.usage({ inputScope: 'turn', ...counts });
    } else if (params.type === 'tool-start') {
      host.modelWorking(false);
      host.toolCalled({ id: params.id, name: params.name, server: params.server, input: params.input });
    } else if (params.type === 'tool-end') {
      host.toolEnded({ id: params.id, failed: params.failed, output: params.output });
      host.modelWorking(true);
    } else if (params.type === 'end') turn.reason = params.reason;
  }

  function outcome({ reason }) {
    if (reason?.kind === 'completed' || reason?.kind === 'max-tokens') return {};
    const error = new Error(reason?.message || `dsh turn ended: ${reason?.kind || 'missing terminal event'}`);
    error.failure = turnFailure({ status: reason?.status, code: reason?.code });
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
    if (Buffer.byteLength(JSON.stringify(params)) + 128 > DSH_MAX_FRAME_BYTES) {
      const error = new Error(`dsh input exceeds the ${DSH_MAX_FRAME_BYTES}-byte frame limit`);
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
    error.message += '; check the instance DSH route and credentials. No alternate provider was selected.';
    return error;
  }

  const dirty = () => Boolean(
    link
    && link.profileHash !== dshProfilePatchHash(home)
    && dshHost(config, { logger }).canReload(link.socket),
  );
  return {
    id: 'dsh', transport: 'socket', policyVersion: 'dsh-shared-host-v1', clearsEffort: true, needsReload: dirty,
    async preflight() {
      assertDshNodeVersion();
      const invocation = dshInvocation(config.dshBin || 'dsh', ['--version']);
      const answer = await probe(invocation.command, invocation.args, environment());
      version = dshVersionText(answer.stdout, answer.stderr);
      if (version) {
        assertSupportedDshVersion(version);
        if (!isTestedDshVersion(version)) logger.warn('dsh_version_untested', { version, tested: DSH_TESTED.join(', ') });
      }
    },
    async launch({ systemPrompt, authorityToken, model, effort }) {
      const attached = link;
      attached.requested = { model: model || DSH_DEFAULT_MODEL, effort };
      const { socket, token, profileHash } = await dshHost(config, { logger }).connect({
        role: 'router', owner: 'router', policy: systemPrompt, cwd: config.workspace, authority: authorityToken,
        // A legacy router hands nothing off: it works with a worker's tools.
        preset: config.scheduler === 'legacy' ? 'worker' : 'router',
        enforceRouterBudget: config.scheduler === 'workers',
      }, { timeoutMs: timeouts.startTimeoutMs });
      attached.profileHash = profileHash ?? dshProfilePatchHash(home);
      attached.socket = socket;
      attached.token = token;
      return socket;
    },
    attach(io) {
      const attached = { sessionId: null, turn: null, model: '', effort: '' };
      attached.peer = new JsonRpcPeer({ ...io, label: 'dsh', logger, idPrefix: 'dsh',
        maxFrameBytes: DSH_MAX_FRAME_BYTES, defaultTimeoutMs: timeouts.controlTimeoutMs,
        onMessage: frame => onMessage(attached, frame), onOverflow: error => host.fatal(error) });
      link = attached;
    },
    receive(chunk) { link?.peer.read(chunk); },
    detach(error) { const attached = link; link = null; attached?.peer.close(error); },
    async connect() {
      const attached = link;
      const { model } = attached.requested;
      let { effort } = attached.requested;
      const { token } = attached;
      attached.token = null;
      const hello = await attached.peer.request('session/bind', { token });
      if (!dshHostSupports(hello, DSH_SESSION_METHODS)) throw new Error('incompatible DSH host plugin');
      try {
        const info = await request(attached, 'superagent/llm/model/info', parseDshModel(model), timeouts.startTimeoutMs);
        const entry = { id: model, isDefault: true, effortsKnown: true,
          efforts: knownEfforts(info?.reasoning?.efforts?.map(item => item.id)) };
        attached.models = [entry];
        effort = compatibleModelEffort(entry, effort) ?? '';
      } catch (error) {
        logger.warn('dsh_initial_model_info_failed', { model, error: error.message });
      }
      attached.model = model;
      attached.effort = effort || '';
      // On a fresh home DSH's launcher creates the profile as it starts.
      // No settings existed to race with in that case; do not restart it again.
      if (attached.profileHash === null) attached.profileHash = dshProfilePatchHash(home);
      return { version, steer: true };
    },
    async open() {
      const attached = link;
      const sessionId = randomUUID();
      try {
        await request(attached, 'session/open', { sessionId, ...selection(attached.model, attached.effort) }, timeouts.startTimeoutMs);
      } catch (error) { throw modelSetupError(error); }
      attached.sessionId = sessionId;
      return { sessionId, model: attached.model, effort: attached.effort, models: attached.models };
    },
    async resume(sessionId, params) {
      const attached = link;
      const model = params.model || attached.model;
      await request(attached, 'session/resume', { sessionId, ...selection(model, attached.effort) }, timeouts.startTimeoutMs);
      attached.sessionId = sessionId;
      const selected = await select(attached, model, attached.effort, timeouts.startTimeoutMs);
      return { sessionId, ...selected, models: attached.models, empty: false };
    },
    async applySettings({ model, effort }) {
      if (dirty()) return null; // Engine relaunches at an idle boundary.
      return select(link, model, effort);
    },
    async listModels() {
      const attached = link;
      const result = await request(attached, 'superagent/llm/models', { efforts: true }, 90_000);
      return (result?.providers ?? []).flatMap(provider => (provider.models ?? []).map(model => ({
        id: `${provider.provider}/${model.id}`, displayName: model.name || model.id,
        isDefault: `${provider.provider}/${model.id}` === attached.model,
        input: model.inputModalities ?? undefined, effortsKnown: Array.isArray(model.efforts), efforts: knownEfforts(model.efforts),
      })));
    },
    prompt(body, handle) {
      const attached = link;
      const turn = { handle, entries: [], seen: new Set(), cancelled: false, reason: null,
        usage: { outputTokens: 0, reasoningTokens: 0 } };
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
