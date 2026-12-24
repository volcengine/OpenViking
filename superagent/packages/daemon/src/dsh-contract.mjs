// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH wire contract (design L2): bridge identity, rows, method names, bind
// spec, error taxonomy, version policy, settings namespace and the frame bound
// the daemon, the bridge inside DSH and the sessions plugin must agree on.
// It imports nothing from OpenViking SuperAgent on purpose (SPEC §5.1); the only
// Node built-ins used are `path` (bind-spec cwd) and `url` (row paths).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DSH_BRIDGE_ROW_ID = 'superagent-dsh-bridge';
export const DSH_BRIDGE_ID = DSH_BRIDGE_ROW_ID;

// Bumped only when a caller-visible part of the bridge surface changes.
// v5: `session/wait` is answered by the bridge (proxied to stock and
// normalized), the hello advertises the OVSA protocol, and unknown methods are
// refused with -32601 instead of forwarded.
export const DSH_BRIDGE_VERSION = 5;

// The OVSA protocol hello advertises alongside the bridge version. The daemon,
// the CLI probe and the bridge all gate on it; a v4 hello has none and is
// refused fail-fast.
export const DSH_PROTOCOL = Object.freeze({ name: 'ovsa-session', version: 1 });

export const DSH_SESSIONS_ROW_ID = 'ovsa-sessions';
export const DSH_SESSION_SERVICE = 'ovsaSessions';
export const DSH_MODULES_SERVICE = 'ovsaDshModules';

export const DSH_SESSION_ROLES = Object.freeze(['router', 'worker']);
export const DSH_PRESET_IDS = Object.freeze({
  router: 'ovsa-router',
  worker: 'ovsa-worker',
});

// Validate and freeze one `BindSpec` (SPEC §5.2): the daemon builds it and the
// sessions plugin consumes it, so both sides run these checks.
export function normalizeDshBindSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('ovsa/session/bind requires a spec object');
  }
  const { role, owner, policy, cwd, socketPath, authority, skillDirs = [] } = spec;
  if (!DSH_SESSION_ROLES.includes(role)) {
    throw new Error(`ovsa/session/bind requires role router or worker, got ${JSON.stringify(role)}`);
  }
  for (const [field, value] of Object.entries({ owner, policy, cwd, socketPath, authority })) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(`ovsa/session/bind requires a non-empty ${field}`);
    }
  }
  if (!Array.isArray(skillDirs) || skillDirs.some(dir => typeof dir !== 'string' || dir.trim() === '')) {
    throw new Error('ovsa/session/bind skillDirs must be an array of non-empty paths');
  }
  return Object.freeze({ role, owner, policy, cwd: path.resolve(cwd), socketPath, skillDirs: Object.freeze([...skillDirs]), authority });
}

// The bind attempt is the caller's fence across a retried bind and a rollback
// (optional on the wire, so an older daemon can still bind to a v4 bridge).
export function normalizeDshBindAttempt(attempt) {
  if (attempt === undefined || attempt === null || attempt === '') return undefined;
  if (typeof attempt !== 'string' || attempt.length > 128) {
    throw new Error('ovsa/session/bind attempt must be a string of at most 128 characters');
  }
  return attempt;
}

// Whether two normalized bind specs are the same record (retry comparison).
export function sameDshBindSpec(left, right) {
  if (left === right) return true;
  return Boolean(left && right)
    && left.role === right.role
    && left.owner === right.owner
    && left.policy === right.policy
    && left.cwd === right.cwd
    && left.socketPath === right.socketPath
    && left.authority === right.authority
    && left.skillDirs.length === right.skillDirs.length
    && left.skillDirs.every((dir, index) => dir === right.skillDirs[index]);
}

export const DSH_OVERLAY_FILENAME = 'ovsa-overlay.json';

export const DSH_BRIDGE_PATH = fileURLToPath(new URL('./dsh-bridge.mjs', import.meta.url));
export const DSH_SESSIONS_PATH = fileURLToPath(new URL('./dsh-plugin/index.mjs', import.meta.url));

export const DSH_SETTINGS_NS = 'llm-pi-ai';
export const DSH_SETTINGS_METHOD_PREFIX = 'superagent/settings/';

// JSON-RPC code DSH's services answer before they mount; the only retryable one.
export const DSH_NOT_READY_CODE = -32002;

// message fallback because the stock server has no structured code for it.
export const DSH_ERROR_CODES = Object.freeze({
  connectionLost: 'DSH_CONNECTION_LOST',
  clientNotRunning: 'DSH_CLIENT_NOT_RUNNING',
  sessionNotOpen: 'DSH_SESSION_NOT_OPEN',
  notReady: 'NOT_READY',
  bridgeIncompatible: 'BRIDGE_INCOMPATIBLE',
  settingsInvalid: 'SETTINGS_INVALID',
  settingsConflict: 'SETTINGS_CONFLICT',
  settingsOverridden: 'SETTINGS_OVERRIDDEN',
  settingsNotConfigurable: 'SETTINGS_NOT_CONFIGURABLE',
  // New codes go live under their target names (schema §5); the DSH_* values
  // above keep their S1 names until the separate rename change.
  protocolUnsupported: 'PROTOCOL_UNSUPPORTED',
  sessionNotFound: 'SESSION_NOT_FOUND',
  notInitialized: 'NOT_INITIALIZED',
  invalidParams: 'INVALID_PARAMS',
});

// The SDK's LF-framed line bound (SPEC §5.1). The daemon reads, the bridge
export const DSH_FRAME_LIMIT_BYTES = 16_000_000;

export const DSH_METHODS = Object.freeze({
  hello: 'superagent/hello',
  bind: 'ovsa/session/bind',
  abandon: 'ovsa/session/abandon',
  authority: 'ovsa/session/authority',
  release: 'ovsa/session/release',
  steer: 'session/steer',
  cancel: 'session/cancel',
  modelSelect: 'superagent/session/model/select',
  models: 'superagent/llm/models',
  modelInfo: 'superagent/llm/model/info',
  settingsDescribe: 'superagent/settings/describe',
  settingsMutate: 'superagent/settings/mutate',
  credentialsSet: 'superagent/credentials/set',
  credentialsUnset: 'superagent/credentials/unset',
  prompt: 'session/prompt',
  wait: 'session/wait',
  resume: 'session/resume',
  workingDirectoryGet: 'session/working-directory/get',
  initialize: 'initialize',
  shutdown: 'shutdown',
});

export const DSH_METHOD_OWNER = Object.freeze(Object.fromEntries([
  [DSH_METHODS.hello, 'bridge'],
  [DSH_METHODS.bind, 'bridge'],
  [DSH_METHODS.abandon, 'bridge'],
  [DSH_METHODS.authority, 'bridge'],
  [DSH_METHODS.release, 'bridge'],
  [DSH_METHODS.steer, 'bridge'],
  [DSH_METHODS.cancel, 'bridge'],
  [DSH_METHODS.modelSelect, 'bridge'],
  [DSH_METHODS.models, 'bridge'],
  [DSH_METHODS.modelInfo, 'bridge'],
  [DSH_METHODS.settingsDescribe, 'bridge'],
  [DSH_METHODS.settingsMutate, 'bridge'],
  [DSH_METHODS.credentialsSet, 'bridge'],
  [DSH_METHODS.credentialsUnset, 'bridge'],
  [DSH_METHODS.prompt, 'stock'],
  [DSH_METHODS.wait, 'bridge'],
  [DSH_METHODS.resume, 'stock'],
  [DSH_METHODS.workingDirectoryGet, 'stock'],
  [DSH_METHODS.initialize, 'stock'],
  [DSH_METHODS.shutdown, 'stock'],
]));

export const DSH_NOTIFICATIONS = Object.freeze({
  sessionEvent: 'session.event',
  sessionStatus: 'session.status',
  sessionEventPlugin: 'session/event',
  agentStatus: 'agent/status',
  subagentStarted: 'subagent.started',
  subagentFinished: 'subagent.finished',
  approvalRequest: 'approval/request',
});

// S1 wire events. The translate whitelist is the only event set that becomes
// `ovsa/session/event`; drop types never consume an OVSA sequence number.
export const DSH_OVSA_EVENT_TYPES = Object.freeze([
  'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end',
]);
export const DSH_OVSA_NOTIFICATIONS = Object.freeze({
  event: 'ovsa/session/event',
  status: 'ovsa/session/status',
  gap: 'ovsa/session/gap',
});
export const DSH_OVSA_GAP_REASONS = Object.freeze({
  translateFailed: 'translate_failed',
  serializeFailed: 'serialize_failed',
  oversized: 'oversized',
});

export const DSH_SESSION_BIND_METHOD = DSH_METHODS.bind;
export const DSH_SESSION_ABANDON_METHOD = DSH_METHODS.abandon;
export const DSH_SESSION_AUTHORITY_METHOD = DSH_METHODS.authority;
export const DSH_SESSION_RELEASE_METHOD = DSH_METHODS.release;
export const DSH_BRIDGE_DAEMON_METHODS = Object.freeze([
  DSH_METHODS.steer, DSH_METHODS.cancel,
  DSH_METHODS.models, DSH_METHODS.modelInfo, DSH_METHODS.modelSelect,
  DSH_METHODS.bind, DSH_METHODS.abandon, DSH_METHODS.authority, DSH_METHODS.release,
  DSH_METHODS.wait,
]);
export const DSH_BRIDGE_CLI_METHODS = Object.freeze([
  ...DSH_BRIDGE_DAEMON_METHODS,
  DSH_METHODS.settingsDescribe, DSH_METHODS.settingsMutate,
  DSH_METHODS.credentialsSet, DSH_METHODS.credentialsUnset,
]);

// Methods the daemon still sends and the stock server answers: the bridge
// forwards only this explicit, short-lived whitelist. Every other method is
// either handled by the bridge or refused with -32601; nothing else reaches
// stock. Delete each entry when that method is absorbed.
export const FORWARDED_NATIVE_METHODS = Object.freeze([
  DSH_METHODS.prompt, DSH_METHODS.resume,
  DSH_METHODS.workingDirectoryGet, DSH_METHODS.initialize, DSH_METHODS.shutdown,
]);

// Schema §0 name for the same binding table; kept as an alias.
export const DSH_UPSTREAM_METHODS = FORWARDED_NATIVE_METHODS;

/** @deprecated use FORWARDED_NATIVE_METHODS; retained as an alias for old imports. */
export const DSH_STOCK_METHODS = FORWARDED_NATIVE_METHODS;

export const DSH_SETTINGS_OPERATIONS = Object.freeze({
  hello: Object.freeze({ bridge: DSH_METHODS.hello, http: 'hello' }),
  describe: Object.freeze({ bridge: DSH_METHODS.settingsDescribe, http: 'describe' }),
  mutate: Object.freeze({ bridge: DSH_METHODS.settingsMutate, http: 'mutate' }),
  credentialsSet: Object.freeze({ bridge: DSH_METHODS.credentialsSet, http: 'credential/set' }),
  credentialsUnset: Object.freeze({ bridge: DSH_METHODS.credentialsUnset, http: 'credential/unset' }),
  models: Object.freeze({ bridge: DSH_METHODS.models, http: 'models' }),
});

export const DSH_STOCK_SERVER_ROW_ID = 'sdk-jsonrpc-server';
export const DSH_DISABLED_HOST_ROWS = Object.freeze([DSH_STOCK_SERVER_ROW_ID, 'hmr', 'schedule']);

export function dshBridgeRow({ bridgePath = DSH_BRIDGE_PATH } = {}) {
  return {
    id: DSH_BRIDGE_ROW_ID,
    name: bridgePath,
    inject: ['sdkAppStartup', 'loader'],
    config: { maxTokensAsSuccess: true },
  };
}

export function dshSessionsRow({ sessionsPath = DSH_SESSIONS_PATH } = {}) {
  return {
    id: DSH_SESSIONS_ROW_ID,
    name: sessionsPath,
    inject: ['agentPresets', DSH_MODULES_SERVICE],
  };
}

export const DSH_MINIMUM = '0.3.0-rc.1';

export const DSH_TESTED = Object.freeze(['0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-alpha.1']);

export const DSH_INSTALL_COMMAND = 'npm i -g @deepseek-ai/dsh';

export const DSH_NODE_MINIMUM = Object.freeze({ major: 24, minor: 9 });

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function numericVersionPart(value, version) {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new Error(`invalid DSH version: ${version}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`invalid DSH version: ${version}`);
  return number;
}

// A 0.x release, but never the tail of a longer dotted number such as a
export function dshVersionText(stdout, stderr = '') {
  const direct = String(stdout ?? '').trim();
  if (direct) return direct;
  return String(stderr ?? '').match(/(?<![\w.])0\.\d+\.\d+(?:-[\w.]+)?\b/)?.[0] ?? '';
}

export function parseDshVersion(value) {
  const raw = String(value ?? '').trim();
  const match = SEMVER.exec(raw);
  if (!match) throw new Error(`invalid DSH version: ${raw || '(empty)'}; expected semver such as 0.3.0-rc.1`);
  return Object.freeze({
    raw,
    major: numericVersionPart(match[1], raw),
    minor: numericVersionPart(match[2], raw),
    patch: numericVersionPart(match[3], raw),
    prerelease: Object.freeze((match[4] ?? '').split('.').filter(Boolean).map(part => (/^\d+$/.test(part) ? numericVersionPart(part, raw) : part))),
  });
}

function compareIdentifiers(left, right) {
  if (left === right) return 0;
  if (typeof left === 'number' && typeof right === 'string') return -1;
  if (typeof left === 'string' && typeof right === 'number') return 1;
  return left < right ? -1 : 1;
}

// Semver precedence, including prerelease ordering.
export function compareDshVersions(left, right) {
  const a = typeof left === 'string' ? parseDshVersion(left) : left;
  const b = typeof right === 'string' ? parseDshVersion(right) : right;
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const comparison = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (comparison) return comparison;
  }
  return 0;
}

export function assertSupportedDshVersion(value) {
  const version = parseDshVersion(value);
  if (compareDshVersions(version, DSH_MINIMUM) < 0) {
    throw new Error(`unsupported DSH version ${version.raw}; requires ${DSH_MINIMUM} or newer (${DSH_INSTALL_COMMAND})`);
  }
  return version.raw;
}

// Whether a release is one the live suites passed on (others only warn).
export function isTestedDshVersion(value) {
  return DSH_TESTED.includes(String(value ?? '').trim());
}

export function assertDshNodeVersion(value = process.versions.node) {
  const version = parseDshVersion(value);
  if (version.major < DSH_NODE_MINIMUM.major
    || (version.major === DSH_NODE_MINIMUM.major && version.minor < DSH_NODE_MINIMUM.minor)) {
    throw new Error(`dsh requires Node >= ${DSH_NODE_MINIMUM.major}.${DSH_NODE_MINIMUM.minor} (daemon runs ${version.raw})`);
  }
  return version.raw;
}

export function bridgeHelloSupports(hello, methods) {
  return hello?.bridge === DSH_BRIDGE_ID
    && Number.isSafeInteger(hello?.version) && hello.version >= DSH_BRIDGE_VERSION
    && hello?.protocol?.name === DSH_PROTOCOL.name
    && hello?.protocol?.version === DSH_PROTOCOL.version
    && Array.isArray(hello?.methods)
    && methods.every(method => hello.methods.includes(method));
}

const NOT_READY_BACKOFF_MS = Object.freeze([100, 200, 400]);
const NOT_READY_CEILING_MS = 3_000;
const DSH_CONNECTION_LOST_MESSAGE = /dsh (?:exited|connection lost|disconnected)|connection lost|socket hang up/i;
// "session" near the phrase: "method not found" or "provider not found" must not
const DSH_SESSION_LOST_MESSAGE = /(?:session[^\n]{0,120}(?:does not exist|not found|no longer exists|missing)|\b(?:unknown|missing|no such|no)\s+session\b)/i;
const DSH_EXIT_MESSAGE = /dsh exited \(code ([^,)]+)/;

export function dshErrorCode(error) {
  const dataCode = error?.data?.code;
  if (typeof dataCode === 'string' && dataCode) return dataCode;
  return typeof error?.code === 'string' && error.code ? error.code : null;
}

export function isDshNotReady(error) {
  return error?.code === DSH_NOT_READY_CODE || error?.rpcCode === DSH_NOT_READY_CODE;
}

// Whether an error means "the DSH process is gone", never a turn's verdict.
export function isDshConnectionLost(error) {
  return dshErrorCode(error) === DSH_ERROR_CODES.connectionLost
    || error?.name === 'DshConnectionLostError'
    || DSH_CONNECTION_LOST_MESSAGE.test(String(error?.message ?? ''));
}

// The bridge owns the one case stock reports without a code (`unknown SDK
// session:`): it answers `SESSION_NOT_FOUND`, so a caller reads the code first
// and keeps the text regex only for the stock messages that never carry one.
export function isDshSessionLost(error) {
  return dshErrorCode(error) === DSH_ERROR_CODES.sessionNotFound
    || DSH_SESSION_LOST_MESSAGE.test(String(error?.message ?? ''));
}

export function dshExitCode(error) {
  return DSH_EXIT_MESSAGE.exec(String(error?.message ?? ''))?.[1] ?? null;
}

export async function retryDshNotReady(run, {
  backoff = NOT_READY_BACKOFF_MS, ceilingMs = NOT_READY_CEILING_MS,
  sleep = defaultSleep, now = Date.now,
} = {}) {
  const deadline = now() + ceilingMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!isDshNotReady(error)) throw error;
      const wait = backoff[attempt] ?? backoff[backoff.length - 1];
      if (now() + wait > deadline) throw error;
      await sleep(wait);
    }
  }
}

function defaultSleep(ms) {
  return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

export class DshSettingsFailure extends Error {
  constructor(message, { code = null, data = undefined, stderr = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = new.target.name;
    if (code !== null) this.code = code;
    if (data !== undefined) this.data = data;
    this.stderr = stderr;
  }
}

// One bridge request per operation; a caller supplies only what varies.
const SETTINGS_CALLS = Object.freeze({
  hello: [DSH_SETTINGS_OPERATIONS.hello.bridge, () => ({})],
  describe: [DSH_SETTINGS_OPERATIONS.describe.bridge, ({ ns = DSH_SETTINGS_NS } = {}) => ({ ns })],
  mutate: [DSH_SETTINGS_OPERATIONS.mutate.bridge, ({ ns = DSH_SETTINGS_NS, ops, expectedRevision } = {}) => ({
    ns, ops, ...(Number.isSafeInteger(expectedRevision) ? { expectedRevision } : {}),
  })],
  credentialsSet: [DSH_SETTINGS_OPERATIONS.credentialsSet.bridge, ({ ref, value }) => ({ ref, value })],
  credentialsUnset: [DSH_SETTINGS_OPERATIONS.credentialsUnset.bridge, ({ ref }) => ({ ref })],
  models: [DSH_SETTINGS_OPERATIONS.models.bridge, () => ({})],
});

export function dshSettingsRequest(name, args = {}) {
  const call = SETTINGS_CALLS[name];
  if (!call) throw new TypeError(`unknown DSH settings operation: ${String(name)}`);
  return { method: call[0], params: call[1](args) };
}

export class DshSettingsSession {
  describeSettings() { return this._settings('describe'); }

  mutateSettings(ops, expectedRevision) {
    if (!Array.isArray(ops) || ops.length === 0) throw this._settingsError('no settings operations were generated');
    return this._settings('mutate', { ops, expectedRevision });
  }

  setCredential(ref, value) { return this._settings('credentialsSet', { ref, value }); }
  unsetCredential(ref) { return this._settings('credentialsUnset', { ref }); }
  listModels() { return this._settings('models'); }
}
