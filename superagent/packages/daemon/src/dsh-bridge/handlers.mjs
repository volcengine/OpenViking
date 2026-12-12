// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import {
  DSH_BRIDGE_ID, DSH_BRIDGE_VERSION, DSH_ERROR_CODES, DSH_METHODS, DSH_NOT_READY_CODE,
  DSH_SESSION_SERVICE, DSH_SETTINGS_METHOD_PREFIX, DSH_SETTINGS_NS,
} from '../dsh-contract.mjs';

export const BRIDGE_ID = DSH_BRIDGE_ID;
export const BRIDGE_VERSION = DSH_BRIDGE_VERSION;

// One provider query may hit the network, so one hung route must not hold the list.
const MODELS_ROUTE_TIMEOUT_MS = 10_000;
// Capability metadata is local in DSH, but the adapter behind it is not.
const MODEL_INFO_TIMEOUT_MS = 10_000;

// Mirrors @deepseek-ai/dsh-credentials `REF_PATTERN`; credentials-local does not
// validate, and an invalid reference would corrupt the document on its next read.
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/;

// JSON-RPC -32002: the service is not mounted yet; callers retry this code only.
export const NOT_READY_CODE = DSH_NOT_READY_CODE;

export class DshBridgeError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

function invalid(message) {
  return new DshBridgeError(-32602, message);
}

function notReady(service) {
  return new DshBridgeError(NOT_READY_CODE, `${service} is not ready`, { code: DSH_ERROR_CODES.notReady, service });
}

// DSH reports settings failures either as plain `Error`s whose only signal is
// the message, or as `SettingsConflictError` with a string code. Both fold into
// one closed code surface so callers route on `data.code` (design §4.2.1).
const SETTINGS_METHOD_PREFIX = DSH_SETTINGS_METHOD_PREFIX;

const SETTINGS_MESSAGE_CODES = Object.freeze([
  [/overridden by a home patch/i, DSH_ERROR_CODES.settingsOverridden],
  [
    /no configurable plugin entry|no longer configurable|is not configurable|is no longer available|is no longer active|no volatile fields/i,
    DSH_ERROR_CODES.settingsNotConfigurable,
  ],
  [/changed since it was read|changed during reload/i, DSH_ERROR_CODES.settingsConflict],
]);

function settingsErrorCode(error, message) {
  for (const [pattern, code] of SETTINGS_MESSAGE_CODES) {
    if (pattern.test(message)) return code;
  }
  // Keep an already machine-routable code; schema refusals carry none.
  return typeof error?.code === 'string' && error.code ? error.code : DSH_ERROR_CODES.settingsInvalid;
}

/**
 * Project a thrown value onto a JSON-RPC error object. Numeric codes pass
 * through; a string code moves into `data.code` under -32603, so callers stay
 * off message matching. Settings methods map to the closed SETTINGS_* surface.
 */
export function bridgeErrorFrame(error, method = '') {
  const message = error instanceof Error ? error.message : String(error);
  if (Number.isSafeInteger(error?.code)) {
    return { code: error.code, message, ...(error?.data === undefined ? {} : { data: error.data }) };
  }
  const stringCode = typeof error?.code === 'string' && error.code ? error.code : undefined;
  const mapped = method.startsWith(SETTINGS_METHOD_PREFIX) ? settingsErrorCode(error, message) : stringCode;
  // The classified code wins over one already in `data`.
  const detail = error?.data;
  const data = detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? { ...detail } : {};
  if (mapped !== undefined) data.code = mapped;
  // Carry both revisions so the caller's retry is one round trip shorter.
  if (mapped === DSH_ERROR_CODES.settingsConflict) {
    if (Number.isSafeInteger(error?.expected)) data.expected = error.expected;
    if (Number.isSafeInteger(error?.actual)) data.actual = error.actual;
  }
  // A non-object detail is kept beside the code, not dropped.
  if (detail !== undefined && (detail === null || typeof detail !== 'object' || Array.isArray(detail))) {
    data.detail = detail;
  }
  return { code: -32603, message, ...(Object.keys(data).length === 0 ? {} : { data }) };
}

function requireService(ctx, name) {
  const service = ctx?.get?.(name);
  if (!service) throw notReady(name);
  return service;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sessionAgent(agents, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) throw invalid('sessionId must be a non-empty string');
  const agent = agents.get(sessionId);
  if (!agent) throw invalid(`session is not loaded: ${sessionId}`);
  return agent;
}

// The provider/model of one model request, both non-empty.
function route(params) {
  const provider = text(params?.provider);
  const model = text(params?.model);
  if (!provider || !model) throw invalid('provider and model must be non-empty strings');
  return { provider, model };
}

// The one settings namespace OpenViking SuperAgent may write.
function settingsNamespace(params) {
  const ns = text(params?.ns) || DSH_SETTINGS_NS;
  if (ns !== DSH_SETTINGS_NS) throw invalid(`unsupported settings namespace: ${ns}`);
  return ns;
}

// Model selection belongs to a root session: a subagent shares its parent's route.
function rootSessionAgent(agents, sessionId) {
  const agent = sessionAgent(agents, sessionId);
  if (agent?.session?.header?.origin === 'subagent') {
    throw invalid(`session is a subagent, not a root session: ${sessionId}`);
  }
  return agent;
}

function errorPayload(error) {
  return {
    code: error?.code === undefined ? 'BRIDGE_ERROR' : String(error.code),
    message: error instanceof Error ? error.message : String(error),
  };
}

// Race a provider lookup against a local bound. The underlying call accepts no
// signal, so it keeps running; the handled branch above the race keeps its late
// rejection from surfacing as an unhandled one.
function withTimeout(promise, ms, label) {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${ms}ms`);
      error.code = 'BRIDGE_TIMEOUT';
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([guarded, expired]).finally(() => clearTimeout(timer));
}

/** Route id → its configured `apiKeyEnv` reference, from the settings document. */
function credentialRefs(settings) {
  const refs = new Map();
  if (!settings) return refs;
  try {
    const descriptor = settings.describe({ redactSecrets: true }).find(row => row.ns === DSH_SETTINGS_NS);
    const providers = descriptor?.value?.providers;
    if (!providers || typeof providers !== 'object') return refs;
    for (const [route, profile] of Object.entries(providers)) {
      const ref = profile?.apiKeyEnv;
      if (typeof ref === 'string' && ref) refs.set(route, ref);
    }
  } catch {
    // Credential enrichment is advisory; a settings failure must not blank the
    // model list.
  }
  return refs;
}

/** `{present, known}` for one reference; `known:false` means retry later. */
async function credentialPresence(credentials, ref) {
  if (!credentials) return { present: null, known: false };
  try {
    const info = await credentials.describe(ref);
    return { present: info?.configured === true, known: true };
  } catch {
    return { present: null, known: false };
  }
}

// Bridge request handlers. `superagent/hello` advertises every other key, so the
// advertised list cannot drift from what the bridge answers.
export function createBridgeHandlers({
  ctx = {}, agents, createUserMessage,
  modelsTimeoutMs = MODELS_ROUTE_TIMEOUT_MS,
  modelInfoTimeoutMs = MODEL_INFO_TIMEOUT_MS,
}) {
  const handlers = {
    // The sessions plugin owns the bind table; the bridge only carries the request.
    [DSH_METHODS.bind](params) {
      const sessions = requireService(ctx, DSH_SESSION_SERVICE);
      if (typeof params?.sessionId !== 'string') throw invalid('sessionId must be a non-empty string');
      return sessions.bind(params);
    },
    [DSH_METHODS.abandon](params) {
      const sessions = requireService(ctx, DSH_SESSION_SERVICE);
      const sessionId = text(params?.sessionId);
      if (!sessionId) throw invalid('sessionId must be a non-empty string');
      return sessions.abandon(sessionId, params?.attempt);
    },
    // A reused session keeps its MCP closure; the token moves per turn.
    [DSH_METHODS.authority](params) {
      const sessions = requireService(ctx, DSH_SESSION_SERVICE);
      if (typeof params?.sessionId !== 'string') throw invalid('sessionId must be a non-empty string');
      return sessions.setAuthority(params);
    },
    [DSH_METHODS.release](params) {
      const sessions = requireService(ctx, DSH_SESSION_SERVICE);
      const sessionId = text(params?.sessionId);
      if (!sessionId) throw invalid('sessionId must be a non-empty string');
      return sessions.release(sessionId);
    },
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
      // `cancel` returns void; `cancelled` is the status read before the call.
      const cancelled = agent.status === 'running';
      agent.cancel({ kind: 'user' }, { keepInbox: params.keepInbox ?? false });
      return { cancelled };
    },
    async [DSH_METHODS.models]() {
      const llm = requireService(ctx, 'llm');
      const settings = ctx?.get?.('settings') ?? null;
      const credentials = ctx?.get?.('credentials') ?? null;
      const refs = credentialRefs(settings);
      // Routes are queried together; each carries its own bound.
      return {
        providers: await Promise.all(llm.listProviders().map(async (route) => {
          const entry = {
            provider: route.id,
            name: route.name ?? route.id,
            models: [],
            error: null,
            credential: null,
          };
          const ref = refs.get(route.id);
          if (ref) entry.credential = { ref, ...(await credentialPresence(credentials, ref)) };
          try {
            const models = await withTimeout(
              llm.listModels(route.id), modelsTimeoutMs, `listModels(${route.id})`,
            );
            entry.models = models.map(model => ({
              id: model.id,
              name: model.name,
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
      const llm = requireService(ctx, 'llm');
      // Bounded locally so a hung adapter fails this request, not the caller.
      return withTimeout(
        llm.resolveModelInfo(provider, model), modelInfoTimeoutMs, `resolveModelInfo(${provider}/${model})`,
      );
    },
    async [DSH_METHODS.modelSelect](params) {
      const agent = rootSessionAgent(agents, params.sessionId);
      const { provider, model } = route(params);
      const effort = params.reasoningEffort;
      if (effort !== undefined && (typeof effort !== 'string' || effort.length === 0)) {
        throw invalid('reasoningEffort must be a non-empty string');
      }
      if (typeof agent?.model?.select !== 'function') {
        throw new DshBridgeError(-32603, 'session does not expose model selection');
      }
      const llm = requireService(ctx, 'llm');
      // resolveCallConfig materializes adapter defaults; record only the request.
      const selection = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      await llm.resolveCallConfig(selection);
      agent.model.select(selection);
      return { provider, model, reasoningEffort: effort ?? null };
    },
    [DSH_METHODS.settingsDescribe](params) {
      const ns = settingsNamespace(params);
      const settings = requireService(ctx, 'settings');
      const descriptor = settings.describe({ redactSecrets: true }).find(row => row.ns === ns);
      return { ns, descriptor: descriptor ?? null };
    },
    async [DSH_METHODS.settingsMutate](params) {
      const ns = settingsNamespace(params);
      if (!Array.isArray(params.ops) || params.ops.length === 0) {
        throw invalid('ops must be a non-empty array');
      }
      const settings = requireService(ctx, 'settings');
      await settings.mutate(ns, params.ops, params.expectedRevision);
      return { ok: true };
    },
    async [DSH_METHODS.credentialsSet](params) {
      const ref = text(params.ref);
      if (!CREDENTIAL_REF.test(ref)) throw invalid('ref must be a POSIX shell identifier');
      if (typeof params.value !== 'string' || params.value.length === 0) {
        throw invalid('value must be a non-empty string; use unset to remove one');
      }
      const credentials = requireService(ctx, 'credentials');
      // Never echo the value: this error surface reaches logs and chat.
      await credentials.set(ref, params.value);
      return { ok: true };
    },
    async [DSH_METHODS.credentialsUnset](params) {
      const ref = text(params.ref);
      if (!CREDENTIAL_REF.test(ref)) throw invalid('ref must be a POSIX shell identifier');
      const credentials = requireService(ctx, 'credentials');
      await credentials.unset(ref);
      return { ok: true };
    },
  };

  // Installed last so the advertised method list is the handlers themselves.
  handlers[DSH_METHODS.hello] = () => ({
    bridge: BRIDGE_ID,
    version: BRIDGE_VERSION,
    methods: Object.keys(handlers).filter(name => name !== DSH_METHODS.hello),
  });
  return handlers;
}
