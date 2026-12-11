// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

function frozenStrings(values) {
  return Object.freeze([...values]);
}

// How a runtime keeps its own OpenViking plugin out, so that OpenViking SuperAgent's memory
// (the daemon and the Core's openviking_* tools) is the only one the agent
// sees. Every runtime must declare one (see ov-isolation.mjs and
// docs/openviking-ownership.md):
// - launch-args: the launcher passes arguments that switch the plugin off;
// - config-home: the launcher points the runtime at an OpenViking SuperAgent-owned config home;
// - closed: the runtime loads no plugins at all;
// - remote: the runtime runs elsewhere and loads nothing from this machine.
export const OV_ISOLATION = Object.freeze(['launch-args', 'config-home', 'closed']);

function runtimeDefinition({
  id,
  aliases,
  directAliases = [],
  defaultModel = '',
  canonicalDefault = defaultModel,
  models = [],
  efforts = [],
  ovIsolation,
  capabilities,
}) {
  if (!OV_ISOLATION.includes(ovIsolation)) {
    throw new Error(`runtime ${id} must declare how it keeps its own OpenViking plugin out (ovIsolation: ${OV_ISOLATION.join(' | ')}); see docs/openviking-ownership.md`);
  }
  return Object.freeze({
    id,
    ovIsolation,
    aliases: frozenStrings(aliases),
    directAliases: frozenStrings(directAliases),
    defaultModel,
    canonicalDefault,
    models: frozenStrings(models),
    efforts: frozenStrings(efforts),
    capabilities: Object.freeze({ ...capabilities }),
  });
}

export const DEFAULT_RUNTIME_ID = 'codex';

// The base model-id rule: what `/model` accepts by default and what a select
// request may carry onto the wire.
//
// It is a character whitelist on purpose. A catalogue may report, and DSH may
// serve, ids outside it (`a b`, `c#d`, non-ASCII); accepting them here would
// widen every runtime's `/model` input, and a space or a `#` cannot be told
// apart from a typo in a chat command. Those ids stay valid configuration --
// nothing in this file rewrites or removes one -- and `/model` says so
// explicitly instead of pretending they do not exist.
//
// The bound applies to the COMPLETE id (route/model), which is what `/model`
// receives; a `dsh:`-style runtime qualifier names the runtime, is not part of
// the id, and never counts against the bound.
export const MODEL_ID_PATTERN = /^[A-Za-z0-9._:\/\[\]-]{1,256}$/;

// DSH is the one runtime with measured evidence that a route id may carry `+`
// (a real dsh 0.2.2-rc.1 lists and selects `m+v1`). The decision is to keep the
// original rule everywhere else and open `+` only on the path that needs it, so
// `/model` and the select path ask `modelIdPattern(runtime)` instead of using
// the base constant directly.
export const DSH_MODEL_ID_PATTERN = /^[A-Za-z0-9._:@+\/\[\]-]{1,256}$/;

// The one bound both rules share, read out of the pattern so a message can
// never promise a different limit from the rule it describes.
export const MODEL_ID_MAX_LENGTH = Number(/\{1,(\d+)\}/.exec(MODEL_ID_PATTERN.source)?.[1]) || 256;

const MODEL_ID_SYMBOLS = Object.freeze(['.', '_', ':', '/', '[', ']', '-']);
const DSH_MODEL_ID_SYMBOLS = Object.freeze(['.', '_', ':', '@', '+', '/', '[', ']', '-']);

function isDshRuntime(runtimeOrAlias) {
  return getRuntimeDefinition(runtimeOrAlias)?.id === 'dsh';
}

/**
 * The model-id rule for one runtime. DSH admits `+` on measured evidence; every
 * other runtime, and an unknown/omitted one, uses the base rule.
 * @param {unknown} [runtimeOrAlias] - runtime id or alias.
 * @returns {RegExp} the rule `/model` and the select path apply.
 */
export function modelIdPattern(runtimeOrAlias) {
  return isDshRuntime(runtimeOrAlias) ? DSH_MODEL_ID_PATTERN : MODEL_ID_PATTERN;
}

/**
 * The punctuation one runtime's rule admits, in the order user-facing messages
 * list them. Kept beside the patterns so a message cannot promise a character
 * the rule refuses, or hide one it accepts.
 * @param {unknown} [runtimeOrAlias] - runtime id or alias.
 * @returns {readonly string[]}
 */
export function modelIdSymbols(runtimeOrAlias) {
  return isDshRuntime(runtimeOrAlias) ? DSH_MODEL_ID_SYMBOLS : MODEL_ID_SYMBOLS;
}

/**
 * Assert one model id against the rule for a runtime.
 * @param {unknown} value - the id as typed or as reported by a catalogue.
 * @param {unknown} [runtimeOrAlias] - runtime id or alias; omitted means the base rule.
 * @returns {string} the same value, when it is valid.
 * @throws {Error} `Invalid model name: <value>` otherwise.
 */
export function assertModelId(value, runtimeOrAlias) {
  const raw = String(value ?? '');
  if (!modelIdPattern(runtimeOrAlias).test(raw)) throw new Error(`Invalid model name: ${raw}`);
  return raw;
}

/**
 * Which part of the rule an id breaks, so a caller can report length as length
 * and characters as characters instead of calling every refusal a character
 * problem.
 * @param {unknown} value - the id alone, with any runtime qualifier already removed.
 * @param {unknown} [runtimeOrAlias] - runtime id or alias; omitted means the base rule.
 * @returns {'empty'|'length'|'characters'|null} null when the id is valid.
 */
export function modelIdProblem(value, runtimeOrAlias) {
  const raw = String(value ?? '');
  if (!raw) return 'empty';
  if (raw.length > MODEL_ID_MAX_LENGTH) return 'length';
  return modelIdPattern(runtimeOrAlias).test(raw) ? null : 'characters';
}

// Capabilities declare behaviour; no other place decides it by runtime name.
// - activeInput: 'steer' writes input arriving mid-turn into the live turn,
//   'queue-next-turn' holds it for the next one;
// - turnCancel: 'in-place' ends the live turn in the same process and session,
//   'none' leaves the loop breaker a fresh session instead;
// - usage: 'reported' when agent.turn_completed carries the turn's token counts;
// - worker: whether workers run on this runtime's CLI (worker-executor.mjs);
// - midTurnExit: 'resume' when the session outlives a process that was lost or
//   stopped inside a turn, because the CLI repairs the turn it left open when
//   the session is loaded again. Omitted ('lose') for a CLI whose transcript
//   may or may not hold an input nobody saw it acknowledge: that session is
//   never resumed, and a fresh one reads the journal from the start
//   (engine.mjs, losing the process).
// An instance may narrow its declaration once it knows the CLI's version.
export const RUNTIME_CATALOG = Object.freeze({
  codex: runtimeDefinition({
    id: 'codex',
    ovIsolation: 'launch-args',
    aliases: ['codex'],
    // The union Codex accepts across its model catalogue: current gpt-6 models
    // add `max` and `ultra`, while older models still take `none` and `minimal`.
    // Which of them one model offers is answered by that model's own catalogue;
    // the router's `/effort` already validates against it.
    efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'selectable',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: true,
      // Where model actions go: the Core agent tools (MCP), or the Worker's lark-cli.
      agentTools: 'core',
    },
  }),
  traex: runtimeDefinition({
    id: 'traex',
    ovIsolation: 'launch-args',
    aliases: ['traex', 'trae', 'traecli', 'trae-cli'],
    directAliases: ['traex', 'trae', 'traecli', 'trae-cli'],
    canonicalDefault: 'traex',
    efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'selectable',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: true,
      agentTools: 'core',
    },
  }),
  claude: runtimeDefinition({
    id: 'claude',
    ovIsolation: 'launch-args',
    aliases: ['claude'],
    canonicalDefault: 'claude',
    models: ['sonnet', 'opus', 'haiku', 'fable'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'selectable',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: true,
      agentTools: 'core',
    },
  }),
  pi: runtimeDefinition({
    id: 'pi',
    ovIsolation: 'launch-args',
    aliases: ['pi'],
    directAliases: ['pi'],
    canonicalDefault: 'pi',
    efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'selectable',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: true,
      agentTools: 'core',
    },
  }),
  dsh: runtimeDefinition({
    id: 'dsh',
    // OpenViking SuperAgent gives DSH a private DSH_HOME (`<dataDir>/dsh/home`) and its own
    // `--patch` overlay, so the runtime never reads the owner's `~/.dsh`
    // plugins, skills or credentials. That is config-home isolation: the flags
    // only select the profile and the patch file.
    ovIsolation: 'config-home',
    aliases: ['dsh', 'deepseek-harness'],
    directAliases: ['dsh', 'deepseek-harness'],
    // A bare `dsh` selector must resolve to a model the runtime can apply: an
    // empty default made /runtime dsh stage "" and then fail the
    // "target runtime did not apply the requested model" comparison.
    defaultModel: 'deepseek-official/deepseek-flash',
    canonicalDefault: 'dsh',
    // The static list is what attributes a bare model to this runtime and what
    // supplies the built-in production default. The live catalog comes from DSH
    // itself (bridge v2 `superagent/llm/models`) and also serves the operator's own
    // routes (deepseek-chat and the like), so model selection is dynamic
    // rather than limited to this list. Efforts are the union DSH understands;
    // which of them a model offers is answered per model.
    models: ['deepseek-official/deepseek-flash', 'deepseek-official/deepseek-v4-pro'],
    efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    capabilities: {
      modelCatalog: 'dynamic', effortControl: 'selectable', activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place', usage: 'reported', worker: true,
      agentTools: 'core',
      // A resumed DSH session closes the turn its log left open: synthetic tool
      // results for calls whose outcome was never recorded, then a turn/end of
      // reason 'interrupted' (dsh-session repair.ts, applied by agents.resume).
      // Dropping the session would throw away the transcript that repair is
      // for, and with it everything the turn had already read or written.
      midTurnExit: 'resume',
    },
  }),
  opencode: runtimeDefinition({
    id: 'opencode',
    ovIsolation: 'config-home',
    aliases: ['opencode'],
    directAliases: ['opencode'],
    canonicalDefault: 'opencode',
    // OpenCode 1 ACP exposes no daemon-side reasoning-effort API; reasoning is
    // selected per model variant. A session/prompt sent during a live turn
    // joins that turn, so input arriving mid-turn goes straight in
    // (runtime/drivers/opencode.mjs).
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'unsupported',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'none',
      worker: false,
      agentTools: 'core',
    },
  }),
  qoder: runtimeDefinition({
    id: 'qoder',
    // The daemon starts `qoderclicn --sdk`; each session's worker runs with
    // empty setting sources, no built-in skills and only the Core's MCP server
    // (runtime/drivers/qoder.mjs). What still loads is checked from the
    // session init message.
    ovIsolation: 'launch-args',
    aliases: ['qoder', 'qodercli', 'qoderclicn', 'qcn'],
    directAliases: ['qoder', 'qodercli', 'qoderclicn', 'qcn'],
    canonicalDefault: 'qoder',
    // The live catalogue comes from daemon.get_models and the session's
    // available_models_update messages; a bare `qoder` selector stages no
    // model, which is the account's own default (Auto).
    models: [],
    // Reasoning depth is a per-model thinking parameter, not a daemon-side
    // effort selector, so /effort is not offered for this runtime.
    efforts: [],
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'unsupported',
      // A message written while a turn runs joins it: the worker reads it before
      // its next model request and answers both with one result (1.1.104).
      activeInput: 'steer',
      scopePolicy: 'any',
      // The session control request `interrupt` ends the live turn in place.
      turnCancel: 'in-place',
      // Each result carries the model call's token counts.
      usage: 'reported',
      // One-shot print workers resume their own task session.
      worker: true,
      agentTools: 'core',
    },
  }),
  agy: runtimeDefinition({
    id: 'agy',
    ovIsolation: 'config-home',
    aliases: ['agy', 'antigravity'],
    directAliases: ['agy', 'antigravity'],
    canonicalDefault: 'agy',
    // Antigravity encodes the effort in the model id suffix (see `agy models`),
    // so there is no separate effort control. A session/prompt sent during a
    // live turn takes that turn over, so input arriving mid-turn goes straight
    // in; an agy older than 1.5.20 gets it as the next turn
    // (runtime/drivers/agy.mjs).
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'unsupported',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: true,
      agentTools: 'core',
    },
  }),
  copilot: runtimeDefinition({
    id: 'copilot',
    ovIsolation: 'config-home',
    aliases: ['copilot', 'github-copilot'],
    directAliases: ['copilot', 'github-copilot'],
    canonicalDefault: 'copilot',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    // Copilot runs as its headless JSON-RPC server, not over ACP: an ACP
    // session/prompt sent during a live turn cancels the running tool call,
    // while the headless session.send has an `immediate` mode that joins the
    // run (runtime/drivers/copilot.mjs). Reasoning efforts come per model
    // from its model list.
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'selectable',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: false,
      agentTools: 'core',
    },
  }),
  droid: runtimeDefinition({
    id: 'droid',
    ovIsolation: 'config-home',
    aliases: ['droid', 'factory-droid'],
    directAliases: ['droid', 'factory-droid'],
    canonicalDefault: 'droid',
    efforts: ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    // Factory Droid runs over stream-jsonrpc with per-model reasoning efforts.
    // A droid.add_user_message placed `end_of_turn` during a running loop is
    // read by that loop before its next model request, so input arriving
    // mid-turn goes straight in (runtime/drivers/droid.mjs).
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'selectable',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: false,
      agentTools: 'core',
    },
  }),
  deerflow: runtimeDefinition({
    id: 'deerflow',
    // Daemon writes isolated config.yaml (memory.enabled: false) and
    // extensions_config.json (OpenViking MCP stripped, Core's personal_agent
    // mounted) under the process's private dir (ov-isolation.mjs).
    ovIsolation: 'config-home',
    aliases: ['deerflow', 'deer-flow'],
    directAliases: ['deerflow', 'deer-flow'],
    canonicalDefault: 'deerflow',
    efforts: ['minimal', 'low', 'medium', 'high'],
    // Embedded DeerFlowClient driven over NDJSON JSON-RPC via deerflow-bridge.py:
    // SQLite-persisted threads, live list_models() + reasoning effort catalog,
    // mid-turn steering via before_model middleware, and in-place cancellation.
    capabilities: {
      modelCatalog: 'dynamic',
      effortControl: 'selectable',
      activeInput: 'steer',
      scopePolicy: 'any',
      turnCancel: 'in-place',
      usage: 'reported',
      worker: false,
      agentTools: 'core',
    },
  }),
});

export const RUNTIME_IDS = frozenStrings(Object.keys(RUNTIME_CATALOG));

export const RUNTIME_ALIASES = Object.freeze(Object.fromEntries(
  RUNTIME_IDS.flatMap((id) => RUNTIME_CATALOG[id].aliases.map((alias) => [alias, id])),
));

export function getRuntimeDefinition(runtimeOrAlias) {
  const id = Object.hasOwn(RUNTIME_ALIASES, runtimeOrAlias)
    ? RUNTIME_ALIASES[runtimeOrAlias]
    : runtimeOrAlias;
  return Object.hasOwn(RUNTIME_CATALOG, id) ? RUNTIME_CATALOG[id] : null;
}

/**
 * Whether a reported model is only the runtime's canonical default: the
 * manifest's runtime selector ("pi", "opencode"), which stands for "no model
 * chosen" and is not an id anyone can pick. A runtime whose own list serves that
 * name (DSH's deepseek-flash) has a real model and answers false, so
 * its default keeps being named as a model.
 * @param {unknown} runtimeOrAlias - runtime id or alias.
 * @param {unknown} model - the model a snapshot reports.
 * @returns {boolean}
 */
export function isRuntimeDefaultModel(runtimeOrAlias, model) {
  const definition = getRuntimeDefinition(runtimeOrAlias);
  const raw = String(model ?? '');
  if (!definition || !raw || raw !== definition.canonicalDefault) return false;
  return !definition.models.includes(raw);
}

// Resolve the selected model before consulting capabilities. Never combine
// efforts from unrelated models (or fall back from an explicit empty list).
export function currentModelEntry({ runtime, model, resolvedModel, models = [] }) {
  const selected = models.find((entry) => entry.id === model);
  if (selected) return selected;
  const resolved = models.find((entry) => entry.id === resolvedModel
    || (entry.resolvedModel && [model, resolvedModel].includes(entry.resolvedModel)));
  if (resolved) return resolved;
  if (resolvedModel) return undefined;
  if (!model || model === getRuntimeDefinition(runtime)?.canonicalDefault) {
    return models.find((entry) => entry.isDefault);
  }
  return undefined;
}

export function supportedModelEfforts(snapshot) {
  return currentModelEntry(snapshot)?.efforts ?? [];
}

export function resolveRouterModel(snapshot) {
  const runtime = snapshot?.runtime || '';
  const rawModel = snapshot?.model || '';
  const model = isRuntimeDefaultModel(runtime, rawModel) ? '' : rawModel;
  const entry = currentModelEntry(snapshot ?? {});
  const fallbackDefault = !model && entry?.id && !isRuntimeDefaultModel(runtime, entry.id) ? entry.id : '';
  const resolvedModel = entry?.resolvedModel || snapshot?.resolvedModel || fallbackDefault || '';
  const defaultEffort = entry?.defaultEffort || '';
  return { model, resolvedModel, defaultEffort };
}

// undefined means discovery did not establish capabilities; `null` explicitly
// disables the override for a model that has no effort control. `null` is the
// only spelling of "no override": '' was one too, and it is not a DSH level, so
// persisting it made the next process refuse to construct at all.
export function compatibleModelEffort(entry, effort) {
  if (!entry || entry.effortsKnown === false || !Array.isArray(entry.efforts)) return undefined;
  if (!entry.efforts.length) return null;
  if (entry.efforts.includes(effort)) return effort;
  if (entry.efforts.includes(entry.defaultEffort)) return entry.defaultEffort;
  return entry.efforts.includes('medium') ? 'medium' : entry.efforts[0];
}

export function isModelUnavailableError(error) {
  return classifyModelError(error).kind === 'unknown-model';
}

// Structured model-failure kinds. The coordinator falls back only on
// 'unknown-model'; the other kinds are reported so a gateway that refuses a
// key is never mistaken for a model that does not exist.
export const MODEL_ERROR_KINDS = Object.freeze({
  UNKNOWN_MODEL: 'unknown-model',
  NO_PERMISSION: 'no-permission',
  GATEWAY_ERROR: 'gateway-error',
  TRANSIENT: 'transient',
  EFFORT: 'effort',
});

const MODEL_ERROR_CODES = Object.freeze({
  'MODEL_UNAVAILABLE': MODEL_ERROR_KINDS.UNKNOWN_MODEL,
  'MODEL_NOT_FOUND': MODEL_ERROR_KINDS.UNKNOWN_MODEL,
  'MODEL_UNKNOWN': MODEL_ERROR_KINDS.UNKNOWN_MODEL,
  'UNKNOWN_MODEL': MODEL_ERROR_KINDS.UNKNOWN_MODEL,
  'UNSUPPORTED_REASONING_EFFORT': MODEL_ERROR_KINDS.EFFORT,
  'MISSING_CREDENTIAL': MODEL_ERROR_KINDS.NO_PERMISSION,
  'PERMISSION_DENIED': MODEL_ERROR_KINDS.NO_PERMISSION,
  'PERMISSION_DENIED_ERROR': MODEL_ERROR_KINDS.NO_PERMISSION,
  'FORBIDDEN': MODEL_ERROR_KINDS.NO_PERMISSION,
  'UNAUTHORIZED': MODEL_ERROR_KINDS.NO_PERMISSION,
  'INVALID_API_KEY': MODEL_ERROR_KINDS.NO_PERMISSION,
  'GATEWAY_ERROR': MODEL_ERROR_KINDS.GATEWAY_ERROR,
  'BAD_GATEWAY': MODEL_ERROR_KINDS.GATEWAY_ERROR,
  'UPSTREAM_ERROR': MODEL_ERROR_KINDS.GATEWAY_ERROR,
  'AUTHENTICATION_ERROR': MODEL_ERROR_KINDS.NO_PERMISSION,
  'PERMISSION_ERROR': MODEL_ERROR_KINDS.NO_PERMISSION,
  // A provider's or a CLI's own name for an outage, where no HTTP status
  // came with it (runtime-input.mjs turnFailure).
  'RATE_LIMIT': MODEL_ERROR_KINDS.TRANSIENT,
  'RATE_LIMIT_ERROR': MODEL_ERROR_KINDS.TRANSIENT,
  'RATE_LIMIT_EXCEEDED': MODEL_ERROR_KINDS.TRANSIENT,
  'USAGE_LIMIT_EXCEEDED': MODEL_ERROR_KINDS.TRANSIENT,
  'OVERLOADED_ERROR': MODEL_ERROR_KINDS.TRANSIENT,
  'SERVER_OVERLOADED': MODEL_ERROR_KINDS.TRANSIENT,
  'INTERNAL_SERVER_ERROR': MODEL_ERROR_KINDS.TRANSIENT,
  'HTTP_CONNECTION_FAILED': MODEL_ERROR_KINDS.TRANSIENT,
  'RESPONSE_STREAM_CONNECTION_FAILED': MODEL_ERROR_KINDS.TRANSIENT,
  'RESPONSE_STREAM_DISCONNECTED': MODEL_ERROR_KINDS.TRANSIENT,
  'RESPONSE_TOO_MANY_FAILED_ATTEMPTS': MODEL_ERROR_KINDS.TRANSIENT,
  'ECONNRESET': MODEL_ERROR_KINDS.TRANSIENT,
  'ECONNREFUSED': MODEL_ERROR_KINDS.TRANSIENT,
  'ETIMEDOUT': MODEL_ERROR_KINDS.TRANSIENT,
  'EAI_AGAIN': MODEL_ERROR_KINDS.TRANSIENT,
  'ENOTFOUND': MODEL_ERROR_KINDS.TRANSIENT,
  'UND_ERR_CONNECT_TIMEOUT': MODEL_ERROR_KINDS.TRANSIENT,
  'DSH_RPC_TIMEOUT': MODEL_ERROR_KINDS.TRANSIENT,
  'DSH_CONNECTION_LOST': MODEL_ERROR_KINDS.TRANSIENT,
});

// Bridges rethrow a provider failure as text (`pi stop: error: 429: {…}`), so
// the status can survive only inside the message. Reading it back is what keeps
// a rate limit a rate limit: without it the failure looks unclassifiable and its
// raw text is posted to the conversation (#8280).
const MESSAGE_STATUS = /\b(?:error|status|http)\s*[:=]?\s*([1-5]\d\d)\b|\b([1-5]\d\d)\s*:\s*\{/i;

function statusFromMessage(message) {
  const match = MESSAGE_STATUS.exec(String(message ?? ''));
  const status = Number(match?.[1] ?? match?.[2] ?? 0);
  return status >= 100 && status <= 599 ? status : 0;
}

function httpStatusOf(error) {
  for (const value of [
    error?.status, error?.statusCode, error?.httpStatus,
    error?.response?.status, error?.data?.status, error?.data?.statusCode,
    error?.data?.error?.status, error?.cause?.status,
  ]) {
    const status = Number(value);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  // A JSON-RPC error carrying an HTTP status string in `code` ("404").
  for (const value of [error?.code, error?.data?.code, error?.data?.error?.code]) {
    if (typeof value === 'string' && /^[1-5]\d\d$/.test(value)) return Number(value);
  }
  return 0;
}

// Only reached when nothing structured identifies the failure. Text matching is
// the fallback the DSH adapter's -32603 initialization error needs, never the
// primary signal, and the negative list keeps an outage or a rejected key from
// reading as a missing model.
const MODEL_UNAVAILABLE_TEXT = /\b(?:unknown|invalid|unsupported|unavailable) model\b|\bmodel\b[^\n]{0,180}\b(?:not found|does not exist|not available|not supported|is unavailable|may not exist)\b/i;
const NOT_MODEL_UNAVAILABLE_TEXT = /\b(?:effort|thinking level|reasoning level|reasoning effort|authentication|unauthorized|forbidden|permission|credentials?|API key|network|connection|timed out|timeout|rate limited|too many requests|service (?:is )?unavailable|bad gateway|gateway)\b/i;

/**
 * Classify a model failure from structured signals first — our own error
 * codes, HTTP statuses on the error or its JSON-RPC data — and from the
 * message only when neither exists.
 * @param {unknown} error - any error object or RPC error.
 * @returns {{kind: string|null, status: number, code: string, retryable: boolean}}
 */
export function classifyModelError(error) {
  if (!error || typeof error !== 'object') {
    return { kind: null, status: 0, code: '', retryable: false };
  }
  const code = String(error.code ?? error.data?.code ?? '').trim();
  const status = httpStatusOf(error) || statusFromMessage(error.message);
  const result = (kind) => ({
    kind,
    status,
    code,
    retryable: kind === MODEL_ERROR_KINDS.TRANSIENT || kind === MODEL_ERROR_KINDS.GATEWAY_ERROR,
  });
  if (status === 401 || status === 403) return result(MODEL_ERROR_KINDS.NO_PERMISSION);
  // A gateway answering for the upstream is an outage on the route, not a
  // verdict on the model: report it, retry it, never fall the model back.
  if (status === 502 || status === 503 || status === 504) return result(MODEL_ERROR_KINDS.GATEWAY_ERROR);
  if (status === 408 || status === 425 || status === 429 || status >= 500) return result(MODEL_ERROR_KINDS.TRANSIENT);
  // A 404 is at least as often a wrong path on the route (`POST
  // /v1/chat/completions` against a host that only serves `/v1/messages`) as a
  // missing model, and this classification decides whether ANY runtime silently
  // falls back to a different model. Demand that the answer names a model.
  if (status === 404) {
    return result(MODEL_UNAVAILABLE_TEXT.test(String(error.message ?? ''))
      ? MODEL_ERROR_KINDS.UNKNOWN_MODEL
      : null);
  }
  if (status === 400 || status === 422) {
    // A bad request only names a missing model when it says so; a rejected
    // parameter or an over-long context must not trigger a model fallback.
    return result(MODEL_UNAVAILABLE_TEXT.test(String(error.message ?? '')) ? MODEL_ERROR_KINDS.UNKNOWN_MODEL : null);
  }
  const mapped = MODEL_ERROR_CODES[code];
  if (mapped) return result(mapped);
  const message = String(error.message ?? '');
  if (!message) return result(null);
  // An unstructured -32603 from DSH's initialize names the model but carries no
  // status; the negative list keeps outages and rejected keys out.
  if (NOT_MODEL_UNAVAILABLE_TEXT.test(message)) return result(null);
  if (MODEL_UNAVAILABLE_TEXT.test(message)) return result(MODEL_ERROR_KINDS.UNKNOWN_MODEL);
  return result(null);
}

export function isDirectRuntimeAlias(value) {
  const raw = String(value ?? '');
  return RUNTIME_IDS.some((id) => RUNTIME_CATALOG[id].directAliases.includes(raw));
}

// A runtime whose static models all live on one provider route (dsh and its
// deepseek-official routes) reads a bare model name as a model of that route.
function staticProviderPrefix(definition) {
  const providers = [...new Set(definition.models
    .filter((id) => id.includes('/'))
    .map((id) => id.slice(0, id.indexOf('/'))))];
  return providers.length === 1 ? providers[0] : '';
}

/**
 * The model id a runtime will actually apply. Bare names get the runtime's
 * single catalog provider prefixed; anything else is already canonical.
 * @param {string} runtimeOrAlias - runtime id or alias.
 * @param {string} model - requested model, bare or provider/model.
 * @returns {string} the canonical id, or the input when it cannot be resolved.
 */
export function canonicalRuntimeModel(runtimeOrAlias, model) {
  const definition = getRuntimeDefinition(runtimeOrAlias);
  const raw = String(model ?? '').trim();
  if (!definition || !raw || raw.includes('/')) return raw;
  const provider = staticProviderPrefix(definition);
  return provider ? `${provider}/${raw}` : raw;
}

export function staticModelEntries(runtime = null) {
  const definitions = runtime
    ? [getRuntimeDefinition(runtime)].filter(Boolean)
    : RUNTIME_IDS.map((id) => RUNTIME_CATALOG[id]);
  return definitions.flatMap((definition) => definition.models.map((id) => ({
    id,
    efforts: definition.efforts,
  })));
}

export function parseRuntimeModelSelector(value) {
  const raw = String(value ?? '');
  const qualified = /^([^:]+):(.*)$/.exec(raw);
  const qualifier = qualified && Object.hasOwn(RUNTIME_ALIASES, qualified[1])
    ? qualified[1]
    : null;
  if (qualifier) {
    return {
      raw,
      qualified: true,
      qualifier,
      runtime: RUNTIME_ALIASES[qualifier],
      model: qualified[2],
    };
  }
  const direct = RUNTIME_IDS
    .map((id) => RUNTIME_CATALOG[id])
    .find((definition) => definition.directAliases.includes(raw));
  return {
    raw,
    qualified: false,
    qualifier: null,
    runtime: null,
    model: direct?.defaultModel ?? raw,
  };
}

// The runtime whose static catalogue names this model, or null.
export function staticModelRuntime(model) {
  return RUNTIME_IDS.find((id) => RUNTIME_CATALOG[id].models.includes(model)) ?? null;
}

export function modelMatchesRuntime(model, runtimeOrAlias) {
  const definition = getRuntimeDefinition(runtimeOrAlias);
  if (!definition) return false;
  const owner = staticModelRuntime(model);
  // Legacy configuration inference keeps Claude's known aliases. Interactive
  // model selection instead uses the active runtime's live catalog exclusively.
  if (definition.capabilities.modelCatalog === 'dynamic' && definition.id !== 'claude') {
    return owner === null || owner === definition.id;
  }
  return owner === definition.id;
}

export function resolveRuntimeModelTarget(value, currentRuntime = null) {
  const selector = parseRuntimeModelSelector(value);
  if (selector.qualified) {
    const definition = RUNTIME_CATALOG[selector.runtime];
    const model = canonicalRuntimeModel(definition.id, selector.model || definition.defaultModel);
    return {
      runtime: definition.id,
      model,
      canonical: model || definition.canonicalDefault,
    };
  }

  const direct = RUNTIME_IDS
    .map((id) => RUNTIME_CATALOG[id])
    .find((definition) => definition.directAliases.includes(selector.raw));
  if (direct) {
    return {
      runtime: direct.id,
      model: canonicalRuntimeModel(direct.id, direct.defaultModel),
      canonical: direct.defaultModel || direct.canonicalDefault,
    };
  }

  const owner = staticModelRuntime(selector.model);
  if (owner) {
    const model = canonicalRuntimeModel(owner, selector.model);
    return { runtime: owner, model, canonical: model };
  }
  const current = getRuntimeDefinition(currentRuntime);
  if (current?.capabilities.modelCatalog === 'dynamic' && current.id !== 'claude') {
    const model = canonicalRuntimeModel(current.id, selector.model);
    return {
      runtime: current.id,
      model,
      canonical: model || current.canonicalDefault,
    };
  }
  return { runtime: DEFAULT_RUNTIME_ID, model: selector.model, canonical: selector.model };
}
