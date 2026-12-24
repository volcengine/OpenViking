// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The bridge's wire layer: LF framing, the method handlers, the error taxonomy
// and the stdin/stdout router. Everything here runs inside the DSH process, so it
// imports only Node built-ins and the contract.

import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  DSH_BRIDGE_ID, DSH_BRIDGE_VERSION, DSH_ERROR_CODES, DSH_FRAME_LIMIT_BYTES, DSH_METHODS,
  DSH_NOT_READY_CODE, DSH_OVSA_EVENT_TYPES, DSH_OVSA_GAP_REASONS, DSH_OVSA_NOTIFICATIONS, DSH_PROTOCOL,
  DSH_SESSION_SERVICE, DSH_SETTINGS_METHOD_PREFIX, DSH_SETTINGS_NS, FORWARDED_NATIVE_METHODS,
} from '../dsh-contract.mjs';

export const BRIDGE_ID = DSH_BRIDGE_ID;
export const BRIDGE_VERSION = DSH_BRIDGE_VERSION;
export const NOT_READY_CODE = DSH_NOT_READY_CODE;
// One provider query may hit the network, so one hung route must not hold the list.
const MODELS_ROUTE_TIMEOUT_MS = 10_000;
const MODEL_INFO_TIMEOUT_MS = 10_000;
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LF = 0x0a;
const CR = 0x0d;
const EMPTY = Buffer.alloc(0);
const OVERSIZED_PREFIX_CHARS = 512;
const LF_BYTES = Buffer.from('\n');

// their newline so one bad peer cannot grow this process without bound.
export const MAX_FRAME_BYTES = DSH_FRAME_LIMIT_BYTES;
// Outbound frames are buffered by the stream when a peer reads slowly; beyond
// this bound the bridge disconnects instead of growing without limit.
export const MAX_PENDING_OUTPUT_BYTES = 2 * MAX_FRAME_BYTES;

// A resolved filesystem path as the file: URL `import()` accepts (Windows drive letters).
export const importableModuleUrl = resolved => pathToFileURL(resolved).href;

export class DshBridgeError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

// The hello subscription latch shared by the bridge and the sessions plugin.
// The bridge owns the writer; the plugin receives this hub through the modules
// service it is injected with. `notify` returns a delivery verdict instead of
// throwing: a serialization/oversize miss becomes a gap from the plugin, a
// transport failure disconnects and never becomes a gap.
export function createBridgeEvents() {
  let subscribed = false;
  let publish = null;
  return {
    /** Latch the hello subscription (`capabilities.events: true`). */
    subscribe() {
      subscribed = true;
      return subscribed;
    },
    isSubscribed() {
      return subscribed;
    },
    notify(method, params) {
      if (!subscribed) return { ok: false, reason: 'not_subscribed' };
      if (typeof publish !== 'function') throw new Error('bridge events are not connected to the wire writer');
      return publish(method, params);
    },
    // Internal wiring point for `wireDshBridge`.
    _connect(fn) {
      publish = fn;
    },
  };
}

const invalid = message => new DshBridgeError(-32602, message);
// New methods carry the target INVALID_PARAMS code without changing the shape
// of the existing -32602 sites in this probe.
const invalidParams = message => new DshBridgeError(-32602, message, { code: DSH_ERROR_CODES.invalidParams });
const notReady = service => new DshBridgeError(NOT_READY_CODE, `${service} is not ready`, {
  code: DSH_ERROR_CODES.notReady, service,
});

// Stock reports session/wait failures as plain messages. Only the two known
// cases are normalized; every other stock failure keeps its message, code and
// data and is never turned into "idle".
const WAIT_ERROR_CODES = Object.freeze([
  [/^unknown SDK session:/, DSH_ERROR_CODES.sessionNotFound],
  [/^SDK server is not initialized\b/, DSH_ERROR_CODES.notInitialized],
]);

function waitError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const mapped = WAIT_ERROR_CODES.find(([pattern]) => pattern.test(message))?.[1];
  if (mapped === undefined) return error;
  const data = error?.data !== null && typeof error?.data === 'object' && !Array.isArray(error.data) ? error.data : {};
  return new DshBridgeError(-32603, message, { ...data, code: mapped });
}

// DSH reports settings failures as plain `Error`s whose only signal is the message,
// surface so callers route on `data.code` (design §4.2.1).
const SETTINGS_MESSAGE_CODES = Object.freeze([
  [/overridden by a home patch/i, DSH_ERROR_CODES.settingsOverridden],
  [/no configurable plugin entry|no longer configurable|is not configurable|is no longer available|is no longer active|no volatile fields/i, DSH_ERROR_CODES.settingsNotConfigurable],
  [/changed since it was read|changed during reload/i, DSH_ERROR_CODES.settingsConflict],
]);

function settingsErrorCode(error, message) {
  for (const [pattern, code] of SETTINGS_MESSAGE_CODES) if (pattern.test(message)) return code;
  return typeof error?.code === 'string' && error.code ? error.code : DSH_ERROR_CODES.settingsInvalid;
}

// Project a thrown value onto a JSON-RPC error object. Numeric codes pass
export function bridgeErrorFrame(error, method = '') {
  const message = error instanceof Error ? error.message : String(error);
  if (Number.isSafeInteger(error?.code)) {
    return { code: error.code, message, ...(error?.data === undefined ? {} : { data: error.data }) };
  }
  const stringCode = typeof error?.code === 'string' && error.code ? error.code : undefined;
  const mapped = method.startsWith(DSH_SETTINGS_METHOD_PREFIX) ? settingsErrorCode(error, message) : stringCode;
  const detail = error?.data;
  const data = detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? { ...detail } : {};
  if (mapped !== undefined) data.code = mapped;
  if (mapped === DSH_ERROR_CODES.settingsConflict) {
    if (Number.isSafeInteger(error?.expected)) data.expected = error.expected;
    if (Number.isSafeInteger(error?.actual)) data.actual = error.actual;
  }
  if (detail !== undefined && (detail === null || typeof detail !== 'object' || Array.isArray(detail))) {
    data.detail = detail;
  }
  return { code: -32603, message, ...(Object.keys(data).length === 0 ? {} : { data }) };
}

const requireService = (ctx, name) => {
  const service = ctx?.get?.(name);
  if (!service) throw notReady(name);
  return service;
};
const text = value => (typeof value === 'string' ? value.trim() : '');

const sessionAgent = (agents, sessionId) => {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) throw invalid('sessionId must be a non-empty string');
  const agent = agents.get(id);
  if (!agent) throw invalid(`session is not loaded: ${id}`);
  return agent;
};

function route(params) {
  const provider = text(params?.provider);
  const model = text(params?.model);
  if (!provider || !model) throw invalid('provider and model must be non-empty strings');
  return { provider, model };
}

function settingsNamespace(params) {
  const ns = text(params?.ns) || DSH_SETTINGS_NS;
  if (ns !== DSH_SETTINGS_NS) throw invalid(`unsupported settings namespace: ${ns}`);
  return ns;
}

function rootSessionAgent(agents, sessionId) {
  const agent = sessionAgent(agents, sessionId);
  if (agent?.session?.header?.origin === 'subagent') throw invalid(`session is a subagent, not a root session: ${sessionId}`);
  return agent;
}

const errorPayload = error => ({
  code: error?.code === undefined ? 'BRIDGE_ERROR' : String(error.code),
  message: error instanceof Error ? error.message : String(error),
});

// Race a provider lookup against a local bound: the underlying call accepts no
function withTimeout(promise, ms, label) {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { code: 'BRIDGE_TIMEOUT' })), ms);
    timer.unref?.();
  });
  return Promise.race([guarded, expired]).finally(() => clearTimeout(timer));
}

function credentialRefs(settings) {
  const refs = new Map();
  if (!settings) return refs;
  try {
    const descriptor = settings.describe({ redactSecrets: true }).find(row => row.ns === DSH_SETTINGS_NS);
    const providers = descriptor?.value?.providers;
    if (!providers || typeof providers !== 'object') return refs;
    for (const [routeId, profile] of Object.entries(providers)) {
      if (typeof profile?.apiKeyEnv === 'string' && profile.apiKeyEnv) refs.set(routeId, profile.apiKeyEnv);
    }
  } catch {
    // Credential enrichment is advisory; a settings failure must not blank the list.
  }
  return refs;
}

async function credentialPresence(credentials, ref) {
  if (!credentials) return { present: null, known: false };
  try {
    return { present: (await credentials.describe(ref))?.configured === true, known: true };
  } catch {
    return { present: null, known: false };
  }
}

// advertised list cannot drift from what the bridge answers.
export function createBridgeHandlers({
  ctx = {}, agents, createUserMessage, proxy = null, events = null,
  modelsTimeoutMs = MODELS_ROUTE_TIMEOUT_MS,
  modelInfoTimeoutMs = MODEL_INFO_TIMEOUT_MS,
}) {
  const sessions = () => requireService(ctx, DSH_SESSION_SERVICE);
  const rawId = (params) => {
    if (typeof params?.sessionId !== 'string') throw invalid('sessionId must be a non-empty string');
    return params.sessionId;
  };
  const trimId = (params) => {
    const id = text(params?.sessionId);
    if (!id) throw invalid('sessionId must be a non-empty string');
    return id;
  };
  const waitId = (params) => {
    const id = text(params?.sessionId);
    if (!id) throw invalidParams('sessionId must be a non-empty string');
    return id;
  };
  const handlers = {
    // The sessions plugin owns the bind table; the bridge only carries the request.
    [DSH_METHODS.bind]: params => sessions().bind({ ...params, sessionId: rawId(params) }),
    [DSH_METHODS.abandon]: params => sessions().abandon(trimId(params), params?.attempt),
    [DSH_METHODS.authority]: params => sessions().setAuthority({ ...params, sessionId: rawId(params) }),
    [DSH_METHODS.release]: params => sessions().release(trimId(params)),
    [DSH_METHODS.steer](params) {
      const agent = sessionAgent(agents, params.sessionId);
      if (!Array.isArray(params.contentBlocks) || params.contentBlocks.length === 0) {
        throw invalid('session/steer requires a non-empty contentBlocks array');
      }
      if (params.contentBlocks.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
        throw invalid('session/steer accepts text content blocks only');
      }
      const message = createUserMessage({ content: params.contentBlocks, source: { kind: 'user' } });
      agent.steer(message);
      return { messageId: message.id };
    },
    [DSH_METHODS.cancel](params) {
      const agent = sessionAgent(agents, params.sessionId);
      if (params.keepInbox !== undefined && typeof params.keepInbox !== 'boolean') {
        throw invalid('session/cancel keepInbox must be a boolean');
      }
      const cancelled = agent.status === 'running';
      agent.cancel({ kind: 'user' }, { keepInbox: params.keepInbox ?? false });
      return { cancelled };
    },
    async [DSH_METHODS.models]() {
      const llm = requireService(ctx, 'llm');
      const settings = ctx?.get?.('settings') ?? null;
      const credentials = ctx?.get?.('credentials') ?? null;
      const refs = credentialRefs(settings);
      return {
        providers: await Promise.all(llm.listProviders().map(async (route_) => {
          const entry = { provider: route_.id, name: route_.name ?? route_.id, models: [], error: null, credential: null };
          const ref = refs.get(route_.id);
          if (ref) entry.credential = { ref, ...(await credentialPresence(credentials, ref)) };
          try {
            const models = await withTimeout(llm.listModels(route_.id), modelsTimeoutMs, `listModels(${route_.id})`);
            entry.models = models.map(model => ({
              id: model.id, name: model.name,
              inputModalities: model.inputModalities === undefined ? null : [...model.inputModalities],
            }));
          } catch (error) {
            entry.error = errorPayload(error);
          }
          return entry;
        })),
      };
    },
    async [DSH_METHODS.modelInfo](params) {
      const { provider, model } = route(params);
      return withTimeout(requireService(ctx, 'llm').resolveModelInfo(provider, model), modelInfoTimeoutMs,
        `resolveModelInfo(${provider}/${model})`);
    },
    async [DSH_METHODS.modelSelect](params) {
      const agent = rootSessionAgent(agents, params.sessionId);
      const { provider, model } = route(params);
      const effort = params.reasoningEffort;
      if (effort !== undefined && (typeof effort !== 'string' || effort.length === 0)) {
        throw invalid('reasoningEffort must be a non-empty string');
      }
      if (typeof agent?.model?.select !== 'function') throw new DshBridgeError(-32603, 'session does not expose model selection');
      const llm = requireService(ctx, 'llm');
      // resolveCallConfig materializes adapter defaults; record only the request.
      const selection = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      await llm.resolveCallConfig(selection);
      agent.model.select(selection);
      return { provider, model, reasoningEffort: effort ?? null };
    },
    [DSH_METHODS.settingsDescribe](params) {
      const ns = settingsNamespace(params);
      const descriptor = requireService(ctx, 'settings').describe({ redactSecrets: true }).find(row => row.ns === ns);
      return { ns, descriptor: descriptor ?? null };
    },
    async [DSH_METHODS.settingsMutate](params) {
      const ns = settingsNamespace(params);
      if (!Array.isArray(params.ops) || params.ops.length === 0) throw invalid('ops must be a non-empty array');
      await requireService(ctx, 'settings').mutate(ns, params.ops, params.expectedRevision);
      return { ok: true };
    },
    async [DSH_METHODS.credentialsSet](params) {
      const ref = text(params.ref);
      if (!CREDENTIAL_REF.test(ref)) throw invalid('ref must be a POSIX shell identifier');
      if (typeof params.value !== 'string' || params.value.length === 0) {
        throw invalid('value must be a non-empty string; use unset to remove one');
      }
      // Never echo the value: this error surface reaches logs and chat.
      await requireService(ctx, 'credentials').set(ref, params.value);
      return { ok: true };
    },
    async [DSH_METHODS.credentialsUnset](params) {
      const ref = text(params.ref);
      if (!CREDENTIAL_REF.test(ref)) throw invalid('ref must be a POSIX shell identifier');
      await requireService(ctx, 'credentials').unset(ref);
      return { ok: true };
    },
    // Stock still owns the wait; the bridge correlates its response under an
    // internal id and normalizes both sides of the call. It never creates a
    // session: an unknown id is SESSION_NOT_FOUND, exactly as stock says.
    async [DSH_METHODS.wait](params) {
      const sessionId = waitId(params);
      if (typeof proxy !== 'function') {
        throw new DshBridgeError(-32603, 'session/wait cannot reach the stock server');
      }
      try {
        await proxy(DSH_METHODS.wait, { sessionId }); // stock answers `{}` on success
      } catch (error) {
        throw waitError(error);
      }
      return { idle: true };
    },
  };

  handlers[DSH_METHODS.hello] = (params) => {
    // S1: `capabilities.events: true` latches the subscription; the advertised
    // list is the five whitelisted OVSA event types. `rawEvents` stays off.
    if (params?.capabilities?.events === true) events?.subscribe?.();
    const subscribed = events?.isSubscribed?.() === true;
    return {
      bridge: BRIDGE_ID,
      version: BRIDGE_VERSION,
      protocol: DSH_PROTOCOL,
      methods: Object.keys(handlers).filter(name => name !== DSH_METHODS.hello),
      capabilities: { events: subscribed ? [...DSH_OVSA_EVENT_TYPES] : [], rawEvents: false },
    };
  };
  return handlers;
}

// LF-only frame reader over raw bytes: lines decode as UTF-8 (a multi-byte
// character split across chunks is never decoded piecewise), a trailing CR is the
// CRLF terminator, U+2028/U+2029 stay content, and an over-long line is dropped
// with `onOversized(prefix)`. `readline` is unusable: it also splits on
// U+2028/U+2029, which JSON strings may contain unescaped.
export class DshBridgeFramer {
  constructor({ onFrame, onOversized = () => {}, maxFrameBytes = MAX_FRAME_BYTES } = {}) {
    this.onFrame = onFrame;
    this.onOversized = onOversized;
    this.maxFrameBytes = maxFrameBytes;
    this.pending = EMPTY;
    this.pendingBytes = 0;
    this.skipping = false;
    this.closed = false;
  }

  push(chunk) {
    let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
    while (rest.length > 0 && !this.closed) {
      if (this.skipping) {
        const newline = rest.indexOf(LF);
        if (newline < 0) return;
        this.skipping = false;
        rest = rest.subarray(newline + 1);
        continue;
      }
      const newline = rest.indexOf(LF);
      const segment = newline < 0 ? rest : rest.subarray(0, newline);
      rest = newline < 0 ? EMPTY : rest.subarray(newline + 1);
      if (this.pendingBytes + segment.length > this.maxFrameBytes) {
        const prefix = Buffer.concat([this.pending, segment.subarray(0, OVERSIZED_PREFIX_CHARS)])
          .subarray(0, OVERSIZED_PREFIX_CHARS).toString('utf8');
        this.pending = EMPTY;
        this.pendingBytes = 0;
        this.skipping = newline < 0;
        this.onOversized(prefix);
        continue;
      }
      if (newline < 0) {
        this.pending = this.pending.length === 0 ? Buffer.from(segment) : Buffer.concat([this.pending, segment]);
        this.pendingBytes += segment.length;
        continue;
      }
      const line = this.pending.length === 0 ? segment : Buffer.concat([this.pending, segment]);
      this.pending = EMPTY;
      this.pendingBytes = 0;
      this.deliver(line);
    }
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    const tail = this.pending;
    const skipping = this.skipping;
    this.pending = EMPTY;
    this.pendingBytes = 0;
    this.skipping = false;
    if (!skipping && tail.length > 0) this.deliver(tail);
  }

  deliver(line) {
    const end = line.length > 0 && line[line.length - 1] === CR ? line.length - 1 : line.length;
    const text = line.toString('utf8', 0, end);
    if (!text.trim()) return;
    this.onFrame({ text, line: line.subarray(0, end) });
  }
}

// JSON-RPC params are an object when present. Anything else is the caller's
function requestParams(params) {
  if (params === undefined) return {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw Object.assign(new Error('params must be an object'), { code: -32602 });
  return params;
}

// here, everything else is forwarded byte-for-byte. The bridge's method names
export function wireDshBridge({
  ctx, stock, createUserMessage, config = {}, input = process.stdin, output = process.stdout,
  events = null, eventFrameLimitBytes = MAX_FRAME_BYTES,
  maxPendingOutputBytes = MAX_PENDING_OUTPUT_BYTES, exit = null,
}) {
  const eventsHub = events ?? createBridgeEvents();
  const forwarded = new PassThrough();
  const pending = new Set();
  // A stock-proxied call (session/wait) travels under an internal id the daemon
  // never sees. Stock's response to that id is consumed here; the daemon only
  // receives the normalized answer under its own id.
  const proxyPrefix = `ovsa-bridge-wait-${randomUUID()}-`;
  const proxyPending = new Map();
  let proxySeq = 0;
  let finished = false;
  let stockPending = EMPTY;
  let disconnected = null;
  let exitProcess = typeof exit === 'function' ? exit : null;

  const outputQueuedBytes = () => (Number.isFinite(output?.writableLength) ? output.writableLength : 0);
  const disconnectedResult = () => ({ ok: false, reason: 'disconnected' });

  // Stop writing and make the daemon see a dead connection. This is the plain
  // write-failure / overflow / close path: there is no gap for it.
  function disconnect(reason, error = null, quiet = false) {
    if (disconnected) return;
    disconnected = reason;
    if (quiet) {
      // A normal stream close during shutdown: stop writing and settle the
      // pending proxy calls, but never turn a graceful exit into a failure.
      try { failProxyPending(proxyGone(`output ${reason}`)); } catch {}
      try { finishInput(); } catch {}
      return;
    }
    console.error(`[${BRIDGE_ID}] disconnecting: ${reason}${error ? ` (${error.message ?? error})` : ''}`);
    try { failProxyPending(proxyGone(`output ${reason}`)); } catch {}
    try { finishInput(); } catch {}
    try { output?.destroy?.(); } catch {}
    try { input?.destroy?.(); } catch {}
    if (exitProcess) {
      try { exitProcess(1); } catch {}
    }
  }

  // One ordered stdout path for responses, forwarded stock frames and OVSA
  // notifications. `writeRaw` is the bounded writer: a backlog over the bound
  // disconnects instead of growing without limit.
  function writeRaw(data) {
    if (disconnected) return disconnectedResult();
    if (output?.destroyed || output?.writableEnded) {
      disconnect('output closed', null, true);
      return disconnectedResult();
    }
    const bytes = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data), 'utf8');
    if (outputQueuedBytes() + bytes > maxPendingOutputBytes) {
      disconnect('backpressure overflow');
      return disconnectedResult();
    }
    try {
      output.write(data);
      return { ok: true };
    } catch (error) {
      disconnect('write failed', error);
      return disconnectedResult();
    }
  }

  // stdout carries the protocol only: an unserializable response is still answered
  // as a JSON-RPC frame, and a write failure goes to stderr and disconnects.
  const writeFrame = (frame) => {
    let text = null;
    try { text = `${JSON.stringify(frame)}\n`; } catch {}
    if (text === null) {
      try {
        text = `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'the response could not be serialized' } })}\n`;
      } catch {}
    }
    if (text === null) return void console.error(`[${BRIDGE_ID}] response could not be serialized`);
    if (!writeRaw(text).ok && !disconnected) console.error(`[${BRIDGE_ID}] response write failed`);
  };
  const respond = (id, { result, error }) => writeFrame({ jsonrpc: '2.0', id,
    ...(error ? { error } : { result: result === undefined ? null : result }) });
  const writeOutput = (chunk) => {
    if (!writeRaw(chunk).ok && !disconnected) console.error(`[${BRIDGE_ID}] output write failed`);
  };
  const forward = (line) => {
    if (forwarded.writableEnded || forwarded.destroyed) return;
    try { forwarded.write(Buffer.concat([line, LF_BYTES])); } catch (error) { console.error(`[${BRIDGE_ID}] forward failed`, error); }
  };

  // OVSA notification writer: owns serialization and the outbound frame bound
  // so the plugin can turn a miss into a gap. A gap that itself cannot be
  // written disconnects (the stream must not silently miss its explanation).
  function publishNotification(method, params) {
    if (disconnected) return disconnectedResult();
    if (!eventsHub.isSubscribed()) return { ok: false, reason: 'not_subscribed' };
    let text;
    try { text = JSON.stringify({ jsonrpc: '2.0', method, params }); }
    catch {
      if (method === DSH_OVSA_NOTIFICATIONS.gap) { disconnect('gap serialization failed'); return disconnectedResult(); }
      return { ok: false, reason: DSH_OVSA_GAP_REASONS.serializeFailed };
    }
    if (Buffer.byteLength(text, 'utf8') > eventFrameLimitBytes) {
      if (method === DSH_OVSA_NOTIFICATIONS.gap) { disconnect('gap is oversized'); return disconnectedResult(); }
      return { ok: false, reason: DSH_OVSA_GAP_REASONS.oversized };
    }
    return writeRaw(`${text}\n`).ok ? { ok: true } : disconnectedResult();
  }
  if (typeof eventsHub._connect === 'function') eventsHub._connect(publishNotification);

  // Stock no longer writes the real stdout: this tap correlates the responses
  // to bridge-proxied internal ids and forwards every other frame byte-for-byte
  // (notifications, responses to still-forwarded native methods, server calls).
  // Once a client subscribes, stock notifications are replaced by OVSA
  // `ovsa/session/event|status|gap` and filtered here; server requests such as
  // `approval/request` (with an id) still pass through unchanged.
  const deliverStockLine = (line) => {
    let frame = null;
    try { frame = JSON.parse(line.toString('utf8')); } catch {}
    if (frame && typeof frame === 'object' && !Array.isArray(frame)
      && typeof frame.method !== 'string'
      && (typeof frame.id === 'string' || typeof frame.id === 'number')
      && (proxyPending.has(frame.id) || (typeof frame.id === 'string' && frame.id.startsWith(proxyPrefix)))) {
      const waiter = proxyPending.get(frame.id);
      if (waiter) {
        proxyPending.delete(frame.id);
        if (frame.error !== undefined) {
          const detail = frame.error && typeof frame.error === 'object' ? frame.error : {};
          waiter.reject(new DshBridgeError(
            Number.isSafeInteger(detail.code) ? detail.code : -32603,
            typeof detail.message === 'string' ? detail.message
              : (typeof frame.error === 'string' ? frame.error : 'session/wait failed'),
            detail.data,
          ));
        } else {
          waiter.resolve(frame.result);
        }
      }
      return; // an internal proxy response never leaks to the daemon
    }
    if (eventsHub.isSubscribed() && frame && typeof frame === 'object' && !Array.isArray(frame)
      && typeof frame.method === 'string' && !Object.hasOwn(frame, 'id')) {
      return; // subscribed: stock notifications are replaced by OVSA notifications
    }
    writeOutput(Buffer.concat([line, LF_BYTES]));
  };
  const stockOutput = new Writable({
    write(chunk, _encoding, callback) {
      try {
        const current = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        stockPending = stockPending.length === 0 ? current : Buffer.concat([stockPending, current]);
        for (;;) {
          const newline = stockPending.indexOf(LF);
          if (newline < 0) break;
          const line = stockPending.subarray(0, newline);
          stockPending = stockPending.subarray(newline + 1);
          deliverStockLine(line);
        }
      } catch (error) { console.error(`[${BRIDGE_ID}] stock output failed`, error); }
      callback();
    },
    final(callback) {
      if (stockPending.length > 0) deliverStockLine(stockPending);
      stockPending = EMPTY;
      callback();
    },
  });

  const proxyGone = detail => new DshBridgeError(-32603,
    `session/wait failed: the DSH bridge ${detail} before the stock server answered`,
    { code: DSH_ERROR_CODES.connectionLost });
  const failProxyPending = (error) => {
    for (const [id, waiter] of proxyPending) {
      proxyPending.delete(id);
      waiter.reject(error);
    }
  };
  const proxy = (method, params) => new Promise((resolve, reject) => {
    if (finished || forwarded.writableEnded || forwarded.destroyed) {
      reject(proxyGone('closed'));
      return;
    }
    const id = `${proxyPrefix}${++proxySeq}`;
    proxyPending.set(id, { resolve, reject });
    try {
      forwarded.write(Buffer.concat([
        Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8'), LF_BYTES,
      ]));
    } catch (error) {
      proxyPending.delete(id);
      reject(error);
    }
  });

  const handlers = createBridgeHandlers({ ctx, agents: ctx.agents, createUserMessage, proxy, events: eventsHub });
  // Derived, never hand-listed: the advertised methods and the routed methods
  const HANDLED = new Set(Object.keys(handlers));
  const FORWARDED = new Set(FORWARDED_NATIVE_METHODS);

  const framer = new DshBridgeFramer({
    onFrame({ text, line }) {
      let frame;
      try { frame = JSON.parse(text); } catch {
        return forward(line);
      }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame) || typeof frame.method !== 'string') {
        // Responses to stock's server->client requests and non-object frames
        // keep the old path; the bridge does not interpret them.
        return forward(line);
      }
      const hasId = typeof frame.id === 'string' || typeof frame.id === 'number';
      if (!hasId) {
        // A notification has no id to answer. Known/whitelisted notifications
        // keep the old forwarding; an unknown method never reaches stock.
        if (HANDLED.has(frame.method) || FORWARDED.has(frame.method)) return forward(line);
        return;
      }
      if (!HANDLED.has(frame.method)) {
        if (FORWARDED.has(frame.method)) return forward(line);
        // Unknown methods are refused here: stock never sees them.
        return respond(frame.id, { error: { code: -32601, message: `method not found: ${frame.method}` } });
      }
      const task = (async () => {
        try {
          respond(frame.id, { result: await handlers[frame.method](requestParams(frame.params)) });
        } catch (error) {
          respond(frame.id, { error: bridgeErrorFrame(error, frame.method) });
        }
      })().catch(error => {
        console.error(`[${BRIDGE_ID}] response failed`, error);
      }).finally(() => pending.delete(task));
      pending.add(task);
    },
    onOversized(prefix) {
      console.error(`[${BRIDGE_ID}] dropped a request frame over ${MAX_FRAME_BYTES} bytes: ${prefix}`);
    },
  });

  const finishInput = () => {
    if (finished) return;
    finished = true;
    framer.end();
    failProxyPending(proxyGone('input closed'));
    forwarded.end();
  };
  input.on('data', chunk => framer.push(chunk));
  input.once('end', finishInput);
  input.once('close', finishInput);
  input.once('error', (error) => {
    console.error(`[${BRIDGE_ID}] input failed`, error);
    finishInput();
  });
  forwarded.once('close', () => failProxyPending(proxyGone('input closed')));
  forwarded.on('error', (error) => {
    console.error(`[${BRIDGE_ID}] stock input failed`, error);
    failProxyPending(proxyGone('input failed'));
  });
  stockOutput.once('close', () => failProxyPending(proxyGone('output closed')));
  stockOutput.once('error', (error) => {
    console.error(`[${BRIDGE_ID}] stock output failed`, error);
    failProxyPending(proxyGone('output failed'));
  });
  if (typeof output?.once === 'function') {
    output.once('close', () => disconnect('output closed', null, true));
    output.once('error', (error) => disconnect('write failed', error));
  }
  // A stdin that ended before the bridge was wired will never emit 'end'; the
  // stock server must still see EOF or it waits for input forever.
  if (input.readableEnded || input.destroyed) finishInput();
  return stock.apply(ctx, { ...config, input: forwarded, output: stockOutput });
}
