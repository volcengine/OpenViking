// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH wire contract (design L2): the bridge identity, the loader rows, the
// method names, the bind spec, the error taxonomy, the version policy, the
// settings namespace and the frame bound that the daemon, the bridge running
// inside DSH and the sessions plugin must agree on.
//
// This module imports nothing from OpenViking SuperAgent on purpose. DSH loads
// the bridge and the sessions plugin from this tree with its own resolver, so
// any relative import here would either drag daemon code into the DSH process
// or become a runtime dependency of a published DSH installation (SPEC §5.1).
// The only Node built-ins used are `path` (to normalize a bind spec's cwd) and
// the URL helper that turns this module's own path into the two row paths.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The bridge plugin's name, and the loader row id the overlay inserts. */
export const DSH_BRIDGE_ROW_ID = 'superagent-dsh-bridge';
export const DSH_BRIDGE_ID = DSH_BRIDGE_ROW_ID;

/** Bumped only when a caller-visible part of the bridge surface changes. */
export const DSH_BRIDGE_VERSION = 4;

/** The sessions plugin's loader row id and the two services the rows share. */
export const DSH_SESSIONS_ROW_ID = 'ovsa-sessions';
export const DSH_SESSION_SERVICE = 'ovsaSessions';
export const DSH_MODULES_SERVICE = 'ovsaDshModules';

/**
 * The two session roles and the frozen preset id each mounts. Session logs
 * record the preset id, and a resume mounts the recorded one, so these ids are
 * part of the persisted contract.
 */
export const DSH_SESSION_ROLES = Object.freeze(['router', 'worker']);
export const DSH_PRESET_IDS = Object.freeze({
  router: 'ovsa-router',
  worker: 'ovsa-worker',
});

/**
 * Validate and freeze one `BindSpec` (SPEC §5.2). The daemon builds it and the
 * sessions plugin consumes it, so both sides call this one function: a field
 * added on the daemon side cannot silently miss the plugin's checks.
 */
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
  return Object.freeze({
    role, owner, policy, cwd: path.resolve(cwd), socketPath,
    skillDirs: Object.freeze([...skillDirs]), authority,
  });
}

/**
 * The bind attempt is the caller's fence across a retried bind and a rollback:
 * one open/resume uses one attempt, a new attempt is a new lease. It is
 * optional on the wire so a 0.5.8 daemon can still bind to a v4 bridge; the
 * daemon's own client always sends it.
 */
export function normalizeDshBindAttempt(attempt) {
  if (attempt === undefined || attempt === null || attempt === '') return undefined;
  if (typeof attempt !== 'string' || attempt.length > 128) {
    throw new Error('ovsa/session/bind attempt must be a string of at most 128 characters');
  }
  return attempt;
}

/** Whether two normalized bind specs are the same record (retry comparison). */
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

/** The overlay file name inside `<dataDir>/dsh/run/`. */
export const DSH_OVERLAY_FILENAME = 'ovsa-overlay.json';

/** The DSH module each OVSA row loads, resolved beside this file. */
export const DSH_BRIDGE_PATH = fileURLToPath(new URL('./dsh-bridge.mjs', import.meta.url));
export const DSH_SESSIONS_PATH = fileURLToPath(new URL('./dsh-plugin/index.mjs', import.meta.url));

/** The one settings document OVSA reads and writes. */
export const DSH_SETTINGS_NS = 'llm-pi-ai';
export const DSH_SETTINGS_METHOD_PREFIX = 'superagent/settings/';

/** JSON-RPC code DSH's services answer before they mount; the only retryable one. */
export const DSH_NOT_READY_CODE = -32002;

/**
 * Every string code the DSH surface may put on an error, on the error itself or
 * in `data.code`. Callers route on these first; process/session loss keeps a
 * message fallback because the stock server has no structured code for it, and
 * the bridge folds DSH's own failures into the closed settings subset.
 */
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
});

// The SDK's LF-framed line bound (SPEC §5.1). The daemon reads, the bridge
// receives and the driver refuses input against this one number: a frame the
// bridge drops but the daemon sends would be input lost for no shared reason.
export const DSH_FRAME_LIMIT_BYTES = 16_000_000;

/** Every method that crosses the bridge, named once. */
export const DSH_METHODS = Object.freeze({
  // OVSA's own surface, answered by the bridge.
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
  // The stock SDK server's methods; the bridge forwards these untouched.
  prompt: 'session/prompt',
  wait: 'session/wait',
  resume: 'session/resume',
  workingDirectoryGet: 'session/working-directory/get',
  initialize: 'initialize',
  shutdown: 'shutdown',
});

/**
 * Which side answers a method: `bridge` answers in the OVSA process, `stock`
 * is the native SDK server behind it. A method in neither set is a typo.
 */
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
  [DSH_METHODS.wait, 'stock'],
  [DSH_METHODS.resume, 'stock'],
  [DSH_METHODS.workingDirectoryGet, 'stock'],
  [DSH_METHODS.initialize, 'stock'],
  [DSH_METHODS.shutdown, 'stock'],
]));

/** Notification and server-request methods the daemon and the plugin dispatch on. */
export const DSH_NOTIFICATIONS = Object.freeze({
  sessionEvent: 'session.event',
  sessionStatus: 'session.status',
  sessionEventPlugin: 'session/event',
  subagentStarted: 'subagent.started',
  subagentFinished: 'subagent.finished',
  approvalRequest: 'approval/request',
});

// The methods each caller needs `superagent/hello` to advertise. The bridge
// advertises exactly its handler table; these lists are the caller's minimum,
// so a caller can require fewer without reimplementing the surface.
export const DSH_SESSION_BIND_METHOD = DSH_METHODS.bind;
export const DSH_SESSION_ABANDON_METHOD = DSH_METHODS.abandon;
export const DSH_SESSION_AUTHORITY_METHOD = DSH_METHODS.authority;
export const DSH_SESSION_RELEASE_METHOD = DSH_METHODS.release;
export const DSH_BRIDGE_DAEMON_METHODS = Object.freeze([
  DSH_METHODS.steer, DSH_METHODS.cancel,
  DSH_METHODS.models, DSH_METHODS.modelInfo, DSH_METHODS.modelSelect,
  DSH_METHODS.bind, DSH_METHODS.abandon, DSH_METHODS.authority, DSH_METHODS.release,
]);
export const DSH_BRIDGE_CLI_METHODS = Object.freeze([
  ...DSH_BRIDGE_DAEMON_METHODS,
  DSH_METHODS.settingsDescribe, DSH_METHODS.settingsMutate,
  DSH_METHODS.credentialsSet, DSH_METHODS.credentialsUnset,
]);

// Methods the daemon sends but will never see in hello: the stock server
// answers them, and the bridge only forwards them. Listed so a drift test can
// tell "stock method" from "typo" without guessing.
export const DSH_STOCK_METHODS = Object.freeze([
  DSH_METHODS.prompt, DSH_METHODS.wait, DSH_METHODS.resume,
  DSH_METHODS.workingDirectoryGet, DSH_METHODS.initialize, DSH_METHODS.shutdown,
]);

/** One settings operation: its bridge method and the local API's operation name. */
export const DSH_SETTINGS_OPERATIONS = Object.freeze({
  hello: Object.freeze({ bridge: DSH_METHODS.hello, http: 'hello' }),
  describe: Object.freeze({ bridge: DSH_METHODS.settingsDescribe, http: 'describe' }),
  mutate: Object.freeze({ bridge: DSH_METHODS.settingsMutate, http: 'mutate' }),
  credentialsSet: Object.freeze({ bridge: DSH_METHODS.credentialsSet, http: 'credential/set' }),
  credentialsUnset: Object.freeze({ bridge: DSH_METHODS.credentialsUnset, http: 'credential/unset' }),
  models: Object.freeze({ bridge: DSH_METHODS.models, http: 'models' }),
});

/** The stock server row the bridge replaces, and the host rows OVSA turns off. */
export const DSH_STOCK_SERVER_ROW_ID = 'sdk-jsonrpc-server';
export const DSH_DISABLED_HOST_ROWS = Object.freeze([DSH_STOCK_SERVER_ROW_ID, 'hmr', 'schedule']);

/** The loader row that mounts the bridge; one definition, two patch builders. */
export function dshBridgeRow({ bridgePath = DSH_BRIDGE_PATH } = {}) {
  return {
    id: DSH_BRIDGE_ROW_ID,
    name: bridgePath,
    inject: ['sdkAppStartup', 'loader'],
    config: { maxTokensAsSuccess: true },
  };
}

/** The loader row that mounts the sessions plugin. */
export function dshSessionsRow({ sessionsPath = DSH_SESSIONS_PATH } = {}) {
  return {
    id: DSH_SESSIONS_ROW_ID,
    name: sessionsPath,
    inject: ['agentPresets', DSH_MODULES_SERVICE],
  };
}

// ---------------------------------------------------------------- versions --

/**
 * The oldest DSH release this adapter drives; an older one is refused before a
 * process is started. There is no upper bound: a newer release starts, and the
 * bridge handshake below, not the version number, is the real compatibility
 * gate.
 */
export const DSH_MINIMUM = '0.3.0-rc.1';

/**
 * The releases the live DSH suites (OV_SUPERAGENT_REQUIRE_DSH=1) passed on. Any
 * other release at or above the minimum starts with a `dsh_version_untested`
 * warning instead of being refused.
 */
export const DSH_TESTED = Object.freeze(['0.3.0-rc.1', '0.3.0-rc.3']);

/** What setup and the docs tell people to run: npm's current release, not a pin. */
export const DSH_INSTALL_COMMAND = 'npm i -g @deepseek-ai/dsh';

/** The Node major/minor DSH itself requires. */
export const DSH_NODE_MINIMUM = Object.freeze({ major: 24, minor: 9 });

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function numericVersionPart(value, version) {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new Error(`invalid DSH version: ${version}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`invalid DSH version: ${version}`);
  return number;
}

// DSH Desktop's Electron launcher sometimes prints nothing on stdout and logs
// the version to stderr; setup and the daemon read version text the same way.
// A 0.x release, but never the tail of a longer dotted number such as a
// Chromium version, which the launcher may log beside it.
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

/** Semver precedence, including prerelease ordering. */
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

/** Whether a release is one the live suites passed on (others only warn). */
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

/** Whether a `superagent/hello` reply carries the bridge and every method. */
export function bridgeHelloSupports(hello, methods) {
  return hello?.bridge === DSH_BRIDGE_ID
    && Number.isSafeInteger(hello?.version) && hello.version >= DSH_BRIDGE_VERSION
    && Array.isArray(hello?.methods)
    && methods.every(method => hello.methods.includes(method));
}

// ------------------------------------------------------------ error classes --

// 100/200/400 then a 400ms floor, bounded by 3s: the window is ~1s.
const NOT_READY_BACKOFF_MS = Object.freeze([100, 200, 400]);
const NOT_READY_CEILING_MS = 3_000;
const DSH_CONNECTION_LOST_MESSAGE = /dsh (?:exited|connection lost|disconnected)|connection lost|socket hang up/i;
// Stock DSH answers a resume for a session its persistence no longer has with a
// plain message; there is no structured code to route on yet. Require the word
// "session" near the phrase: "method not found" or "provider not found" must not
// clear a task's checkpoint. This is the one place allowed to read that text.
const DSH_SESSION_LOST_MESSAGE = /(?:session[^\n]{0,120}(?:does not exist|not found|no longer exists|missing)|\b(?:unknown|missing|no such|no)\s+session\b)/i;
const DSH_EXIT_MESSAGE = /dsh exited \(code ([^,)]+)/;

/** The string code an error carries, in `data.code` first then `code`. */
export function dshErrorCode(error) {
  const dataCode = error?.data?.code;
  if (typeof dataCode === 'string' && dataCode) return dataCode;
  return typeof error?.code === 'string' && error.code ? error.code : null;
}

/** Whether an error is the bridge's retryable "not mounted yet" answer. */
export function isDshNotReady(error) {
  return error?.code === DSH_NOT_READY_CODE || error?.rpcCode === DSH_NOT_READY_CODE;
}

/** Whether an error means "the DSH process is gone", never a turn's verdict. */
export function isDshConnectionLost(error) {
  return dshErrorCode(error) === DSH_ERROR_CODES.connectionLost
    || error?.name === 'DshConnectionLostError'
    || DSH_CONNECTION_LOST_MESSAGE.test(String(error?.message ?? ''));
}

/** Whether a failed resume means DSH no longer has the session (start fresh). */
export function isDshSessionLost(error) {
  return DSH_SESSION_LOST_MESSAGE.test(String(error?.message ?? ''));
}

/** The exit code text a `dsh exited (...)` connection-loss error carries, if any. */
export function dshExitCode(error) {
  return DSH_EXIT_MESSAGE.exec(String(error?.message ?? ''))?.[1] ?? null;
}

/** Retry a request while the bridge reports NOT_READY; rethrow every other error. */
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
