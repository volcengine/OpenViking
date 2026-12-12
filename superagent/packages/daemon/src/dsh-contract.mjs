// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The DSH wire contract (design L2): the bridge identity, the loader rows, the
// method names, the settings namespace and the frame bound that the daemon,
// the bridge running inside DSH and the sessions plugin must agree on.
//
// This module imports nothing from OpenViking SuperAgent on purpose. DSH loads
// the bridge and the sessions plugin from this tree with its own resolver, so
// any relative import here would either drag daemon code into the DSH process
// or become a runtime dependency of a published DSH installation (SPEC §5.1).
// The one Node built-in used is the URL helper that turns this module's own
// path into the two row paths beside it.
import { fileURLToPath } from 'node:url';

/** The bridge plugin's name, and the loader row id the overlay inserts. */
export const DSH_BRIDGE_ROW_ID = 'superagent-dsh-bridge';
export const DSH_BRIDGE_ID = DSH_BRIDGE_ROW_ID;

/** Bumped only when a caller-visible part of the bridge surface changes. */
export const DSH_BRIDGE_VERSION = 2;

/** The sessions plugin's loader row id and the two services the rows share. */
export const DSH_SESSIONS_ROW_ID = 'ovsa-sessions';
export const DSH_SESSION_SERVICE = 'ovsaSessions';
export const DSH_MODULES_SERVICE = 'ovsaDshModules';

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

// The SDK's LF-framed line bound (SPEC §5.1). The daemon reads, the bridge
// receives and the driver refuses input against this one number: a frame the
// bridge drops but the daemon sends would be input lost for no shared reason.
export const DSH_FRAME_LIMIT_BYTES = 16_000_000;

/** Every method that crosses the bridge, named once. */
export const DSH_METHODS = Object.freeze({
  // OVSA's own surface, answered by the bridge.
  hello: 'superagent/hello',
  bind: 'ovsa/session/bind',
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
export const DSH_SESSION_AUTHORITY_METHOD = DSH_METHODS.authority;
export const DSH_SESSION_RELEASE_METHOD = DSH_METHODS.release;
export const DSH_BRIDGE_DAEMON_METHODS = Object.freeze([
  DSH_METHODS.steer, DSH_METHODS.cancel,
  DSH_METHODS.models, DSH_METHODS.modelInfo, DSH_METHODS.modelSelect,
  DSH_METHODS.bind, DSH_METHODS.authority, DSH_METHODS.release,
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
