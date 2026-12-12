// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH driver speaks the SDK's own session protocol (SPEC §5.1) over
// whichever transport the engine gave it. It owns no process and no host: the
// session is a lease on the shared `dsh --profile sdk-preset` client
// (`dsh-client.mjs`), which binds the role before creating or resuming it.
// `launch()` only issues the lease request; `connect`, `open` and `resume`
// report what the client did and take the session's model route from there.
import { dshInvocation } from '../../../../../managed-dsh.cjs';
import { dshBindSpec, dshHostHome } from '../../dsh-config.mjs';
import {
  assertDshNodeVersion, assertSupportedDshVersion,
  DSH_DEFAULT_MODEL, DSH_EFFORTS, dshModelSelection,
  dshVersionText, parseDshModel,
  retryDshNotReady, sanitizeDshEnv,
} from '../../dsh-runtime.mjs';
import { addDshUsage } from '../../dsh-turn.mjs';
import { turnFailure } from '../../runtime-input.mjs';
import { JsonRpcPeer } from '../jsonrpc-peer.mjs';

const live = (link, current) => link === current && !current.peer.closed;

/**
 * The lease request `launch()` hands the transport; `session` is filled in by
 * `DshLeaseTransport` once the client has opened or resumed it.
 * @typedef {object} DshLeaseRequest
 * @property {string} command  empty: no process is spawned for a lease
 * @property {string[]} args
 * @property {object} env
 * @property {{spec: object, resumeSessionId: string|null, model: string, effort: string}} lease
 * @property {{sessionId: string, cwd?: string, model?: string}|null} session
 */

/**
 * The one `RuntimeTransport` for DSH sessions (SPEC §5.3): a lease on the
 * instance's shared client, carrying the engine's JSON-RPC frames. A `ready`
 * callback starts the client before the first lease (an instance that booted
 * on another runtime), so the bind follows the client and its route migration.
 * `kill()` seals the lease and reports the exit, so engine fallback 6 rebuilds
 * the session on a new lease.
 */
export class DshLeaseTransport {
  constructor(client, ready = null) {
    if (!client || typeof client.lease !== 'function') throw new TypeError('dsh lease transport requires a DshSessionClient');
    this.client = client;
    this.ready = typeof ready === 'function' ? ready : null;
    this.state = 'new';
    this.lease = null;
    this.unsubscribeLost = null;
    this.request = null;
    this.pending = false;
    this.stopped = false;
    // Assigned by the engine before start(), as for every transport.
    this.onStdout = () => {};
    this.onExit = () => {};
    this.exited = false;
    this.fault = null;
  }

  get starting() { return this.pending || this.state === 'starting'; }

  get running() { return this.state === 'running'; }

  get sessionId() { return this.lease?.sessionId ?? null; }

  // Bind and create or restore the session, then run the owner's handshake.
  async start(launch, handshake) {
    if (this.state !== 'new') throw new Error('dsh lease transport already started');
    this.pending = true;
    try {
      const client = this.ready ? await this.ready() : this.client;
      if (this.stopped) throw new Error('dsh lease transport stopped before it started');
      if (!client || typeof client.lease !== 'function') throw new TypeError('dsh lease transport requires a DshSessionClient');
      return await this._open(client, launch, handshake);
    } finally {
      this.pending = false;
    }
  }

  async _open(client, launch, handshake) {
    const request = launch(null);
    const spec = request?.lease;
    if (!spec || typeof spec.spec !== 'object') throw new Error('dsh lease request is missing its bind spec');
    this.request = request;
    this.state = 'starting';
    this.lease = client.lease(spec.spec);
    this.unsubscribeLost = typeof client.onConnectionLost === 'function'
      ? client.onConnectionLost(error => this._exit(error)) : null;
    this.lease.onNotification(frame => this._emit(frame));
    try {
      const opened = spec.resumeSessionId
        ? await this.lease.resume(spec.resumeSessionId)
        : await this.lease.open();
      request.session = opened;
      await handshake();
      this.state = 'running';
    } catch (error) {
      // Fallback 1: a session that cannot be restored gets a fresh one, with
      // the catch-up the engine owes it. A lost connection or an unauthenticated
      // account is not about the transcript, and is left as it is.
      if (spec.resumeSessionId && error.code !== 'DSH_CONNECTION_LOST'
        && error.code !== 'DSH_CLIENT_NOT_RUNNING' && error.kind !== 'auth') {
        error.relaunch = 'fresh';
      }
      this.unsubscribeLost?.();
      this.unsubscribeLost = null;
      await this.lease?.release().catch(() => {});
      this.state = 'ended';
      throw error;
    }
  }

  write(text, timeoutMs) {
    if (this.state !== 'running' && this.state !== 'starting') throw new Error('dsh lease transport is not connected');
    let frame;
    try { frame = JSON.parse(text); } catch { throw new Error('dsh lease transport received a malformed frame'); }
    if (!frame || typeof frame.method !== 'string') return;
    const lease = this.lease;
    if (frame.id === undefined) {
      lease.request(frame.method, frame.params ?? {}, timeoutMs).catch(() => {});
      return;
    }
    lease.request(frame.method, frame.params ?? {}, timeoutMs)
      .then(result => this._emit({ jsonrpc: '2.0', id: frame.id, result: result === undefined ? null : result }))
      .catch(error => this._emit({
        jsonrpc: '2.0', id: frame.id,
        error: {
          code: Number.isSafeInteger(error.code) ? error.code : -32603,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        },
      }));
  }

  // The owner cannot use what this session sends: seal it and report the exit,
  // so the engine's fallback 6 rebuilds the session on a new lease.
  kill(error) {
    this.stopped = true;
    if (this.exited) return;
    this.fault = error ?? new Error('dsh lease transport was killed');
    this.state = 'ended';
    this.unsubscribeLost?.();
    this.unsubscribeLost = null;
    const lease = this.lease;
    if (!lease) { this._exit(this.fault); return; }
    lease.release().catch(() => {}).then(() => this._exit(this.fault));
  }

  async stop() {
    this.stopped = true;
    if (this.state === 'ended' || this.state === 'new') { this.state = 'ended'; return; }
    this.state = 'ended';
    this.unsubscribeLost?.();
    this.unsubscribeLost = null;
    await this.lease?.release().catch(() => {});
  }

  _emit(frame) {
    const text = `${JSON.stringify(frame)}\n`;
    try { this.onStdout(text); } catch (error) { this.client.logger?.warn?.('dsh_transport_stdout_failed', { error: error.message }); }
  }

  _exit(error) {
    if (this.exited) return;
    this.exited = true;
    this.state = 'ended';
    this.unsubscribeLost?.();
    this.unsubscribeLost = null;
    try { this.onExit({ code: null, signal: null, error: error ?? null }); } catch {}
  }
}

// The SDK bridge exposes the session protocol over the client connection this
// driver's transport carries. The driver owns only protocol frames and their
// meaning; Engine owns input queues, receipts, policy, session ledger and
// reconnect, and the client owns the process, the bind and the session.
export function createDshDriver({ config, logger, host, timeouts, probe }) {
  let link;
  let lease = null;
  let version = '';
  const homeDir = dshHostHome(process.env);
  const home = { dataDir: config.dataDir, dshHomeMode: config.dshHomeMode, homeDir };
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
        host.usage(addDshUsage(turn.usage, data.usage));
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
        sessionId: attached.sessionId,
        ...dshModelSelection({ model: model || attached.model || DSH_DEFAULT_MODEL, effort }),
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

  // The session the lease transport opened or resumed for this launch.
  function leasedSession(operation) {
    const opened = lease?.session;
    if (!opened?.sessionId) throw new Error(`dsh ${operation} was called before the lease transport opened a session`);
    return opened;
  }

  // The one-off version probe's environment: instance DSH roots, and nothing of
  // a task or router authority (it must never reach a DSH process or its shell).
  function probeEnvironment() {
    return sanitizeDshEnv(process.env, home);
  }

  // A model's native effort list; null when the model service could not answer
  // (the catalogue stays usable, the entry only lacks capability metadata).
  async function modelEfforts(attached, id, timeout, event) {
    try {
      const info = await request(attached, 'superagent/llm/model/info', parseDshModel(id), timeout);
      return (info?.reasoning?.efforts ?? []).map(item => item.id).filter(item => DSH_EFFORTS.includes(item));
    } catch (error) {
      logger.warn(event, { model: id, error: error.message });
      return null;
    }
  }

  return {
    // No `needsReload`: one client serves every session, and the plugin refuses
    // a second bind of a sealed session, so a per-session relaunch could not
    // resume it. Model and effort changes apply in place with `select`, and a
    // settings document change goes through the native settings service
    // (SPEC §5.9), not a relaunch.
    id: 'dsh', policyVersion: 'dsh-shared-host-v1', clearsEffort: true,
    async preflight() {
      assertDshNodeVersion();
      const invocation = dshInvocation(config.dshBin || 'dsh', ['--version']);
      // The version probe carries no authority and no action socket: nothing of
      // this instance's environment may reach a one-shot run.
      const answer = await probe(invocation.command, invocation.args, probeEnvironment());
      version = dshVersionText(answer.stdout, answer.stderr);
      if (version) assertSupportedDshVersion(version);
    },
    launch({ resume, systemPrompt, authorityToken, model, effort }) {
      lease = {
        command: '', args: [], env: {},
        lease: {
          // The authority stays in the plugin's closure on the DSH side: it
          // never enters the environment, a log or a frame.
          spec: dshBindSpec({
            config,
            role: config.scheduler === 'legacy' ? 'worker' : 'router',
            owner: 'router',
            workspace: config.workspace,
            policy: systemPrompt,
            authority: authorityToken,
          }),
          resumeSessionId: resume ?? null,
          model: model || DSH_DEFAULT_MODEL,
          effort: effort || '',
        },
        session: null,
      };
      return lease;
    },
    attach(io) {
      const attached = { sessionId: null, turn: null, model: '', effort: '', models: [] };
      attached.peer = new JsonRpcPeer({ ...io, label: 'dsh', logger, idPrefix: 'dsh',
        maxFrameBytes: 16_000_000, defaultTimeoutMs: timeouts.controlTimeoutMs,
        onMessage: frame => onMessage(attached, frame), onOverflow: error => host.fatal(error) });
      link = attached;
    },
    receive(chunk) { link?.peer.read(chunk); },
    detach(error) { const attached = link; link = null; attached?.peer.close(error); },
    async connect() {
      const attached = link;
      const opened = leasedSession('connect');
      attached.sessionId = opened.sessionId;
      const requested = lease?.lease?.model || DSH_DEFAULT_MODEL;
      // The client owns the connection handshake (hello and initialize); the
      // catalogue entry comes from the model service on the open session.
      const efforts = await modelEfforts(attached, requested, timeouts.startTimeoutMs, 'dsh_initial_model_info_failed');
      if (efforts) {
        attached.models = [{ id: requested, isDefault: true, effortsKnown: true,
          efforts }];
      }
      // The session's route is the driver's to set before the first prompt; a
      // failed select leaves it unknown, so the start fails here.
      await select(attached, requested, lease?.lease?.effort || '', timeouts.startTimeoutMs);
      return { version, steer: true };
    },
    async open() {
      const attached = link;
      const opened = leasedSession('open');
      attached.sessionId = opened.sessionId;
      return { sessionId: opened.sessionId, model: attached.model, effort: attached.effort, models: attached.models };
    },
    async resume(sessionId, params) {
      const attached = link;
      const opened = leasedSession('resume');
      if (opened.sessionId !== sessionId) {
        throw new Error(`dsh lease resumed ${opened.sessionId}, not ${sessionId}`);
      }
      attached.sessionId = sessionId;
      // The preset is never selected on resume (SPEC §5.6); only the model
      // route is, and only when the request differs from what was selected.
      if (params.model && params.model !== attached.model) {
        await select(attached, params.model, attached.effort, timeouts.startTimeoutMs);
      }
      return { sessionId, model: attached.model, effort: attached.effort, models: attached.models, empty: false };
    },
    async applySettings({ model, effort }) {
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
          const efforts = await modelEfforts(attached, entry.id, 15_000, 'dsh_model_info_failed');
          if (efforts) { entry.efforts = efforts; entry.effortsKnown = true; }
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
