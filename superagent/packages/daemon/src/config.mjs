// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0


import { localSocketPath, supportsFileModes } from './platform/index.mjs';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledDwsCli } from './dws-cli-bin.mjs';
import { bundledLarkCli } from './lark-cli-bin.mjs';
import { managedPiBin } from './pi-runtime.mjs';
import { OV_SOUL_URI } from './conversation-policy.mjs';
import { defaultDshSkillRoots, dshSkillRootChoices } from './dsh-config.mjs';
import { qoderConfigDirEnv, qoderDefaultCli } from './qoder-runtime.mjs';
import { RUNTIME_IDS } from './runtime-catalog.mjs';

// A deployment manifest may name its storage directories with POSIX paths even
// when setup reads it on Windows. Only those manifest settings keep POSIX
// semantics; a path this daemon derives locally (database, lock, default temp)
// is joined with the host's rules.
const MANIFEST_DIR_ENV = Object.freeze([
  'OV_SUPERAGENT_DATA_DIR', 'OV_SUPERAGENT_WORKSPACE', 'OV_SUPERAGENT_TEMP_DIR',
]);
const manifestDirEnv = (name, value) => (MANIFEST_DIR_ENV.includes(name) && String(value).startsWith('/')
  ? path.posix.resolve(value) : path.resolve(value));

const sourceDir = path.dirname(fileURLToPath(import.meta.url));
const { LISTEN_JUDGE_APIS } = createRequire(import.meta.url)('../../../deployment-config.cjs');

// TraeX installs under any of these names; without a configured binary, use
// the first one on PATH.
function traexCommand(env = process.env) {
  const names = ['traex', 'traecli', 'trae-cli'];
  const directories = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const directory of directories) {
      try {
        fs.accessSync(path.join(directory, name), fs.constants.X_OK);
        return name;
      } catch {}
    }
  }
  return names[0];
}
export const moduleDir = path.resolve(sourceDir, '..');
export const projectDir = path.resolve(moduleDir, '..', '..');

function intEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(raw.toLowerCase())) return false;
  throw new Error(`${name} must be a boolean`);
}

// OV_SUPERAGENT_SOUL_URI (agents[].soulUri): where the instance's soul is kept
// in OpenViking. Unset, it is the instance's own viking://~/SOUL.md.
function soulUriEnv() {
  const uri = (process.env.OV_SUPERAGENT_SOUL_URI ?? '').trim();
  if (!uri) return OV_SOUL_URI;
  if (!/^viking:\/\/[^\s%\\?#]+$/.test(uri) && !path.isAbsolute(uri)) {
    throw new Error('OV_SUPERAGENT_SOUL_URI must be a viking:// address or an absolute file path');
  }
  return uri;
}

function openIdEnv(name) {
  const value = (process.env[name] ?? '').trim();
  if (!value) return null;
  if (!/^ou_[A-Za-z0-9_-]+$/.test(value)) throw new Error(`${name} must be a Feishu/Lark open_id (ou_...)`);
  return value;
}

function csvEnv(name) {
  return new Set(
    (process.env[name] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  );
}

function enumEnv(name, fallback, allowed) {
  const value = process.env[name] || fallback;
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function jsonStringArrayEnv(name, fallback = []) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  let value;
  try { value = JSON.parse(raw); } catch {
    throw new Error(`${name} must be a JSON string array`);
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${name} must be a JSON string array`);
  }
  return value;
}

const BUILTIN_CONNECTORS = Object.freeze(['lark', 'weixin', 'email', 'telegram', 'slack', 'qq', 'onebot', 'dingtalk']);
const BUILTIN_CHANNELS = Object.freeze(['lark', 'weixin', 'telegram', 'slack', 'qq', 'onebot']);
// Internal event sources. `timer` is how a reminder is delivered.
const RESERVED_CONNECTOR_IDS = Object.freeze(['timer']);
const EXTERNAL_CONNECTOR_ID = /^[a-z][a-z0-9-]{0,63}$/;

function readablePromptFile(filePath, label) {
  let info;
  try {
    info = fs.statSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`${label} does not exist`);
    throw new Error(`${label} cannot be read`);
  }
  if (!info.isFile()) throw new Error(`${label} must be a regular file`);
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
  } catch {
    throw new Error(`${label} cannot be read`);
  }
}

// A program the operator starts in place of a built-in Connector. It speaks
// protocol 0.2 on stdio. Credentials stay in that program, not in this env.
function externalConnectorsEnv() {
  const raw = process.env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON;
  if (raw === undefined || raw === '') return Object.freeze([]);
  let value;
  try { value = JSON.parse(raw); } catch {
    throw new Error('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON must be a JSON array');
  }
  if (!Array.isArray(value)) throw new Error('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON must be a JSON array');
  const ids = new Set();
  return Object.freeze(value.map((entry, index) => {
    const label = `OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${label} must be an object`);
    const id = String(entry.id ?? '');
    if (!EXTERNAL_CONNECTOR_ID.test(id)) throw new Error(`${label}.id is invalid`);
    if (ids.has(id)) throw new Error(`OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON has two connectors called ${id}`);
    if (BUILTIN_CONNECTORS.includes(id)) throw new Error(`${label}.id must not reuse a built-in connector`);
    if (RESERVED_CONNECTOR_IDS.includes(id)) throw new Error(`${label}.id is reserved`);
    ids.add(id);
    const command = String(entry.command ?? '').trim();
    if (!path.isAbsolute(command)) throw new Error(`${label}.command must be an absolute path`);
    const args = entry.args ?? [];
    if (!Array.isArray(args) || args.length > 16 || args.some((arg) => typeof arg !== 'string' || !arg || arg.length > 256
      || /[\u0000-\u001f\u007f]/.test(arg))) {
      throw new Error(`${label}.args is invalid`);
    }
    const prompt = entry.prompt == null || entry.prompt === '' ? null : String(entry.prompt).trim();
    if (prompt !== null && !path.isAbsolute(prompt)) throw new Error(`${label}.prompt must be an absolute path`);
    const promptPath = prompt === null ? null : path.normalize(prompt);
    if (promptPath !== null) readablePromptFile(promptPath, `${label}.prompt`);
    return Object.freeze({
      id,
      command: path.normalize(command),
      args: Object.freeze([...args]),
      prompt: promptPath,
    });
  }));
}

// agents[].listenJudge, as the manifest loader passes it with its defaults
// applied: the backend the `smart` listen level asks, with its key read from
// the process environment, where secrets.env puts it. null without one.
function listenJudgeEnv() {
  const raw = process.env.OV_SUPERAGENT_LISTEN_JUDGE_JSON;
  if (raw === undefined || raw === '') return null;
  let value = null;
  try { value = JSON.parse(raw); } catch {}
  const { api, model, baseUrl, threshold, apiKeyEnv, body } = value ?? {};
  if (!Object.hasOwn(LISTEN_JUDGE_APIS, api ?? '') || typeof model !== 'string' || !model
    || !/^https?:\/\//.test(baseUrl ?? '') || !(threshold > 0 && threshold <= 1) || !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv ?? '')
    || (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body)))) {
    throw new Error('OV_SUPERAGENT_LISTEN_JUDGE_JSON is invalid');
  }
  const apiKey = (process.env[apiKeyEnv] ?? '').trim();
  if (!apiKey) throw new Error(`listenJudge needs ${apiKeyEnv}: set it in secrets.env or the environment`);
  return Object.freeze({ api, model, baseUrl, threshold, apiKey, ...(body ? { body } : {}) });
}

// The readable part of the OpenViking session id, `<prefix>-<uuid>`: it names
// the session in OpenViking's console and nothing reads it back. `{connectors}`
// is every IM this instance runs, `{channel}` its main IM (the one unsolicited
// notices go to), `{instance}` its id, so one setting names any IM, built-in or
// external, and two installs sharing an OpenViking user stay apart.
const OV_SESSION_PREFIX = /^[a-z][a-z0-9-]*$/;
const OV_SESSION_PREFIX_MAX = 64;
const OV_SESSION_PREFIX_TOKENS = new Set(['channel', 'connectors', 'instance']);

function ovSessionPrefixEnv({ channel, connectors, instanceId }) {
  const values = { channel, connectors: connectors.join('-'), instance: instanceId };
  const template = (process.env.OV_SUPERAGENT_OV_SESSION_PREFIX ?? '').trim();
  let prefix;
  if (template) {
    prefix = template.replace(/\{([^{}]*)\}/g, (token, name) => {
      if (!OV_SESSION_PREFIX_TOKENS.has(name)) {
        throw new Error(`OV_SUPERAGENT_OV_SESSION_PREFIX has no token ${token}; use {channel}, {connectors} or {instance}`);
      }
      return values[name];
    });
  } else {
    // Every IM by name, unless that many do not fit: then the main one.
    prefix = values.connectors.length <= OV_SESSION_PREFIX_MAX ? values.connectors : channel;
  }
  if (!OV_SESSION_PREFIX.test(prefix) || prefix.length > OV_SESSION_PREFIX_MAX) {
    throw new Error('OV_SUPERAGENT_OV_SESSION_PREFIX must expand to 1-64 characters of lowercase letters, digits and dashes, starting with a letter');
  }
  return prefix;
}

function assertLoopbackHost(host) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('OV_SUPERAGENT_HOST must be a loopback address');
  }
}

function privateRegularFileEnv(name) {
  return privateRegularFile(process.env[name], name);
}

// Windows lstat reports 0o666 regardless of ACLs, so mode bits are only
// enforced where the platform has POSIX file modes.
export function privateRegularFile(value, name, enforceFileMode = supportsFileModes) {
  const raw = String(value ?? '').trim();
  if (!raw || !path.isAbsolute(raw)) throw new Error(`${name} must be an absolute path`);
  const resolved = path.normalize(raw);
  const info = fs.lstatSync(resolved);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${name} must be a regular file`);
  if (enforceFileMode && (info.mode & 0o077) !== 0) throw new Error(`${name} must have mode 0600`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error(`${name} must be owned by the daemon user`);
  }
  return resolved;
}

// The email connector's mailboxes: [{ id: 'email-<name>', config: <account file> }].
function emailAccountsEnv() {
  let value = null;
  try { value = JSON.parse(process.env.OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON ?? ''); } catch {}
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON must list the mailboxes of the email connector');
  }
  const ids = new Set();
  return Object.freeze(value.map((entry) => {
    const id = String(entry?.id ?? '');
    if (!/^email-[a-z0-9][a-z0-9-]{0,39}$/.test(id) || ids.has(id)) {
      throw new Error('OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON has an invalid or repeated mailbox id');
    }
    ids.add(id);
    return Object.freeze({ id, configFile: privateRegularFile(entry.config, `email account file of ${id}`) });
  }));
}

function pathsOverlap(left, right) {
  const relative = path.relative(left, right);
  if (relative === '') return true;
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return true;
  const reverse = path.relative(right, left);
  return !reverse.startsWith('..') && !path.isAbsolute(reverse);
}

export function getConfig() {
  const configuredDataDir = process.env.OV_SUPERAGENT_DATA_DIR
    || path.join(os.homedir(), '.ov-superagent', 'data');
  const dataDir = manifestDirEnv('OV_SUPERAGENT_DATA_DIR', configuredDataDir);
  const primaryRuntime = process.env.OV_SUPERAGENT_PRIMARY_RUNTIME
    ? enumEnv('OV_SUPERAGENT_PRIMARY_RUNTIME', '', RUNTIME_IDS) : '';
  // No backup unless one is configured: switching spends another runtime's
  // quota, often another account's, so by default the owner chooses
  // (FailurePolicy tells them how).
  const fallbackRuntime = process.env.OV_SUPERAGENT_FALLBACK_RUNTIME
    ? enumEnv('OV_SUPERAGENT_FALLBACK_RUNTIME', '', RUNTIME_IDS) : '';
  const configuredTempDir = (process.env.OV_SUPERAGENT_TEMP_DIR ?? '').trim();
  if (configuredTempDir && !path.isAbsolute(configuredTempDir)) {
    throw new Error('OV_SUPERAGENT_TEMP_DIR must be an absolute path');
  }
  const configuredWorkspace = process.env.OV_SUPERAGENT_WORKSPACE
    || path.join(os.homedir(), 'Documents', 'work', 'superagent-workspace');
  const workspace = manifestDirEnv('OV_SUPERAGENT_WORKSPACE', configuredWorkspace);
  const host = process.env.OV_SUPERAGENT_HOST || '127.0.0.1';
  assertLoopbackHost(host);
  const externalConnectors = externalConnectorsEnv();
  const externalIds = new Set(externalConnectors.map((item) => item.id));
  const channel = process.env.OV_SUPERAGENT_CHANNEL || 'lark';
  if (!BUILTIN_CHANNELS.includes(channel) && !externalIds.has(channel)) {
    throw new Error('OV_SUPERAGENT_CHANNEL must be a built-in IM or a configured external connector');
  }
  const configuredConnectors = jsonStringArrayEnv('OV_SUPERAGENT_CONNECTORS_JSON');
  const connectors = configuredConnectors.length > 0 ? [...new Set(configuredConnectors)] : [channel];
  if (connectors.some((connector) => !BUILTIN_CONNECTORS.includes(connector) && !externalIds.has(connector))) {
    throw new Error('OV_SUPERAGENT_CONNECTORS_JSON contains an unsupported connector');
  }
  if (!connectors.includes(channel)) {
    throw new Error('OV_SUPERAGENT_CONNECTORS_JSON must include OV_SUPERAGENT_CHANNEL');
  }
  if (externalConnectors.some((item) => !connectors.includes(item.id))) {
    throw new Error('OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON has a connector that is not listed in OV_SUPERAGENT_CONNECTORS_JSON');
  }
  const instanceId = process.env.OV_SUPERAGENT_INSTANCE_ID || 'default';
  const ovSessionPrefix = ovSessionPrefixEnv({ channel, connectors, instanceId });
  // Each mailbox's account and client password, in a file only the daemon user can read.
  const emailAccounts = connectors.includes('email') ? emailAccountsEnv() : [];
  const promptDir = path.join(moduleDir, 'agent');
  if (pathsOverlap(workspace, projectDir)) {
    throw new Error('OV_SUPERAGENT_WORKSPACE must not overlap the running daemon directory');
  }
  if (pathsOverlap(workspace, dataDir)) {
    throw new Error('OV_SUPERAGENT_WORKSPACE must not overlap OV_SUPERAGENT_DATA_DIR');
  }
  const qoderSite = enumEnv('OV_SUPERAGENT_QODER_SITE', 'cn', ['cn', 'global']);
  const dshHomeMode = enumEnv('OV_SUPERAGENT_DSH_HOME_MODE', 'isolated', ['isolated', 'shared']);
  const dshSkillRoots = jsonStringArrayEnv('OV_SUPERAGENT_DSH_SKILL_ROOTS', defaultDshSkillRoots(dshHomeMode));
  const allowedDshSkillRoots = new Set(dshSkillRootChoices(dshHomeMode));
  if (dshSkillRoots.some(root => !allowedDshSkillRoots.has(root)) || new Set(dshSkillRoots).size !== dshSkillRoots.length) {
    throw new Error('OV_SUPERAGENT_DSH_SKILL_ROOTS contains an unknown or repeated root for the selected DSH mode');
  }
  const daemonProfile = (process.env.OV_SUPERAGENT_LARK_PROFILE ?? '').trim();
  const cliProfile = (process.env.LARKSUITE_CLI_PROFILE ?? '').trim();
  if (daemonProfile && cliProfile && daemonProfile !== cliProfile) {
    throw new Error('OV_SUPERAGENT_LARK_PROFILE must match LARKSUITE_CLI_PROFILE');
  }
  // Connector commands run from projectDir; make relative overrides independent
  // of the agent workspace too. Bare command names keep their PATH semantics.
  const cliBin = (value) => (value?.includes('/') || value?.includes(path.sep))
    ? path.resolve(projectDir, value) : value;

  return {
    projectDir,
    dataDir,
    databasePath: path.join(dataDir, 'superagent.sqlite3'),
    lockPath: path.join(dataDir, 'daemon.lock'),
    tempDir: configuredTempDir ? manifestDirEnv('OV_SUPERAGENT_TEMP_DIR', configuredTempDir) : path.join(dataDir, 'tmp'),
    workspace,
    promptDir,
    soulUri: soulUriEnv(),
    // Which group lines wake the agent, per chat (listen-config.mjs).
    listenFile: path.join(dataDir, 'listen.json'),
    // agents[].groupAddressedOnly, legacy: when on, the daemon writes
    // "*": "mention" into a listen.json without "*" at start. Setup moves it
    // into listen.json.
    // TODO(2027-03-01): Remove no later than this date, with the manifest field.
    groupAddressedOnly: boolEnv('OV_SUPERAGENT_GROUP_ADDRESSED_ONLY', false),
    // { api, model, baseUrl, threshold, apiKey } or null; listen.json may use
    // `smart` only with one.
    listenJudge: listenJudgeEnv(),
    openVikingConfigPath: (process.env.OPENVIKING_CLI_CONFIG_FILE || '').trim(),
    // Opt-in per instance (agents[].ovAutoRecall, config file only): besides
    // the preferences it always shows, the daemon runs one OV search per line
    // someone sends (ov-recall.mjs).
    ovAutoRecall: boolEnv('OV_SUPERAGENT_OV_AUTO_RECALL', false),
    // One OpenViking tool request, bounded for the model-facing tools (the
    // faster read/list paths get half of it).
    openVikingToolTimeoutMs: intEnv('OV_SUPERAGENT_OV_TOOL_TIMEOUT_MS', 20_000, { min: 1_000, max: 120_000 }),
    // Prefix of every OpenViking session this instance creates, so a session is
    // named for the IM it speaks rather than for Feishu alone.
    ovSessionPrefix,
    agentName: process.env.OV_SUPERAGENT_AGENT_NAME || process.env.OV_SUPERAGENT_INSTANCE_ID || 'Agent',
    instanceId,
    timerStorage: enumEnv('OV_SUPERAGENT_TIMER_STORAGE', 'ov', ['ov', 'sqlite']),
    upgradeTarget: process.env.OV_SUPERAGENT_UPGRADE_TARGET || process.env.OV_SUPERAGENT_INSTANCE_ID || '',
    channel,
    connectors: Object.freeze(connectors),
    externalConnectors,
    connectorWorkerPath: path.join(sourceDir, 'connectors', 'worker.mjs'),
    actionSocketPath: localSocketPath(dataDir),
    actionMcpPath: path.join(sourceDir, 'actions', 'mcp.mjs'),
    larkCliBin: cliBin(process.env.LARK_CLI_BIN || bundledLarkCli()),
    // Only advertise a bundled or explicitly configured DWS binary.
    dwsCliBin: cliBin(process.env.DWS_CLI_BIN || bundledDwsCli()),
    dwsConfigDir: path.join(dataDir, 'dws-cli'),
    dwsAuthMode: enumEnv('OV_SUPERAGENT_DWS_AUTH_MODE', 'isolated', ['isolated', 'shared']),
    slackCliBin: cliBin(process.env.SLACK_CLI_BIN || undefined),
    ripgrepBin: cliBin(process.env.RIPGREP_BIN || undefined),
    emailAccounts,
    weixinLongPollTimeoutMs: intEnv('OV_SUPERAGENT_WEIXIN_LONG_POLL_TIMEOUT_MS', 35_000, {
      min: 5_000,
      max: 120_000,
    }),
    codexBin: process.env.CODEX_BIN || 'codex',
    traexBin: process.env.TRAEX_BIN || process.env.TRAECLI_BIN || traexCommand(),
    claudeBin: process.env.CLAUDE_BIN || 'claude',
    piBin: process.env.PI_BIN || managedPiBin(),
    opencodeBin: process.env.OPENCODE_BIN || 'opencode',
    agyBin: process.env.AGY_BIN || 'agy',
    copilotBin: process.env.COPILOT_BIN || 'copilot',
    droidBin: process.env.DROID_BIN || 'droid',
    deerflowBin: process.env.DEERFLOW_BIN || 'deerflow',
    deerflowPython: process.env.DEERFLOW_PYTHON || '',
    deerflowConfig: process.env.DEERFLOW_CONFIG || process.env.DEER_FLOW_CONFIG_PATH || '',
    deerflowExtensionsConfig: process.env.DEERFLOW_EXTENSIONS_CONFIG || process.env.DEER_FLOW_EXTENSIONS_CONFIG_PATH || '',
    initialModel: process.env.OV_SUPERAGENT_MODEL || '',
    primaryRuntime,
    fallbackRuntime,
    fallbackReturnAfterMs: intEnv('OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS', 600_000, { min: 0, max: 86_400_000 }),
    codexEffort: enumEnv('OV_SUPERAGENT_CODEX_EFFORT', 'medium', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    traexEffort: enumEnv('OV_SUPERAGENT_TRAEX_EFFORT', 'medium', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    claudeModel: process.env.OV_SUPERAGENT_CLAUDE_MODEL || '',
    claudeEffort: enumEnv('OV_SUPERAGENT_CLAUDE_EFFORT', 'medium', ['low', 'medium', 'high', 'xhigh', 'max']),
    piModel: process.env.OV_SUPERAGENT_PI_MODEL || '',
    piEffort: enumEnv(
      'OV_SUPERAGENT_PI_EFFORT',
      'medium',
      ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    ),
    opencodeModel: process.env.OV_SUPERAGENT_OPENCODE_MODEL || '',
    agyModel: process.env.OV_SUPERAGENT_AGY_MODEL || '',
    // Qoder CN by default (the package and the CLI are separate for Global);
    // qoderConfigDir pins the CLI's config home.
    qoderBin: process.env.QODER_BIN || process.env.QODERCLI_PATH || qoderDefaultCli({ qoderSite }),
    qoderModel: process.env.OV_SUPERAGENT_QODER_MODEL || '',
    qoderMcpConfig: process.env.OV_SUPERAGENT_QODER_MCP_CONFIG || '',
    qoderSite,
    qoderConfigDir: process.env[qoderConfigDirEnv({ qoderSite })] || '',
    copilotModel: process.env.OV_SUPERAGENT_COPILOT_MODEL || '',
    copilotEffort: enumEnv('OV_SUPERAGENT_COPILOT_EFFORT', 'medium', ['low', 'medium', 'high', 'xhigh', 'max']),
    droidModel: process.env.OV_SUPERAGENT_DROID_MODEL || '',
    droidEffort: enumEnv(
      'OV_SUPERAGENT_DROID_EFFORT',
      'medium',
      ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    ),
    deerflowModel: process.env.OV_SUPERAGENT_DEERFLOW_MODEL || '',
    deerflowEffort: enumEnv('OV_SUPERAGENT_DEERFLOW_EFFORT', '', ['', 'minimal', 'low', 'medium', 'high']),
    deerflowSubagents: boolEnv('OV_SUPERAGENT_DEERFLOW_SUBAGENTS', false),
    dshBin: process.env.DSH_BIN || 'dsh',
    dshVersion: process.env.OV_SUPERAGENT_DSH_VERSION || null,
    dshHomeMode,
    dshSkillRoots: Object.freeze([...dshSkillRoots]),
    // Model routes are DSH's own settings document, not a daemon setting and not
    // a manifest field: DSH's own settings service is the only writer, and
    // `ovsa dsh model` plus `/model` are the only callers. This is the effort a
    // fresh instance starts with; the union is what DSH understands for a route
    // (llm-pi-ai/src/catalog.ts).
    dshEffort: enumEnv(
      'OV_SUPERAGENT_DSH_EFFORT',
      'high',
      ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    ),
    // How long a start may take, measured from spawn to the end of the
    // handshake. A dsh launched from source is two `node --import tsx` runs (the
    // version probe and the process itself), and on a loaded machine that is
    // seconds of wall time for work that is milliseconds when idle -- measured
    // here at 0.4 s each on an idle host, and long enough to blow a 30 s bound
    // while an unpack and a second instance start at the same time. A start that
    // times out fails the daemon, so the bound is adjustable.
    dshStartTimeoutMs: intEnv('OV_SUPERAGENT_DSH_START_TIMEOUT_MS', 30_000, { min: 1_000 }),
    // Every backup, Codex included, keeps its own saved/configured model and
    // effort unless explicitly overridden (notices.mjs tryModelFallback).
    fallbackModel: process.env.FALLBACK_MODEL || '',
    host,
    port: intEnv('OV_SUPERAGENT_PORT', 3738, { min: 1, max: 65535 }),
    httpEnabled: boolEnv('OV_SUPERAGENT_HTTP_ENABLED', true),
    logLevel: enumEnv('OV_SUPERAGENT_LOG_LEVEL', 'info', ['debug', 'info', 'warn', 'error']),
    // Debugging only: every protocol frame of an engine runtime, prompts included (runtime/engine.mjs).
    runtimeTraceFile: (process.env.OV_SUPERAGENT_RUNTIME_TRACE ?? '').trim(),
    profile: daemonProfile || cliProfile,
    ignoredSenderIds: csvEnv('OV_SUPERAGENT_IGNORED_SENDER_IDS'),
    sendTimeoutMs: intEnv('OV_SUPERAGENT_SEND_TIMEOUT_MS', 30_000, { min: 1_000 }),
    shutdownTimeoutMs: intEnv('OV_SUPERAGENT_SHUTDOWN_TIMEOUT_MS', 20_000, { min: 5_000, max: 25_000 }),
    maxReplyChars: intEnv('OV_SUPERAGENT_MAX_REPLY_CHARS', 30_000, { min: 100, max: 100_000 }),
    maxEventBytes: intEnv('OV_SUPERAGENT_MAX_EVENT_BYTES', 1_000_000, { min: 1_024, max: 10_000_000 }),
    maxEventAgeMs: intEnv('OV_SUPERAGENT_MAX_EVENT_AGE_MS', 86_400_000, { min: 60_000 }),
    // 0 turns it off.
    maxLarkDeliveryLagMs: intEnv('OV_SUPERAGENT_MAX_LARK_DELIVERY_LAG_MS', 600_000, { min: 0 }),
    idleReactionAfterMs: intEnv('OV_SUPERAGENT_IDLE_REACTION_AFTER_MS', 600_000, {
      min: 0,
      max: 604_800_000,
    }),
    timerOccurrenceCheckDelayMs: intEnv('OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS', 300_000, {
      min: 1_000,
      max: 86_400_000,
    }),
    // Turn-end reminders an undecided chat input gets before it is recorded
    // missing. Its seq comes with each reminder so the next turn end can
    // settle it. One whose delivery the freshness fence held gets one more,
    // first, from a timer.
    decisionReminderLimit: intEnv('OV_SUPERAGENT_DECISION_REMINDER_LIMIT', 2, { min: 0, max: 100 }),
    // How long after the fence held its delivery that timer reminds about a
    // still undecided input (see DecisionPolicy).
    decisionReminderDelayMs: intEnv('OV_SUPERAGENT_DECISION_REMINDER_DELAY_MS', 60_000, { min: 1_000, max: 3_600_000 }),
    ovCommitOnly: boolEnv('EXPERIMENTAL_OV_COMMIT_ONLY', false),
    // agents[].scheduler: legacy puts every input into the running turn at
    // once; inbox holds inputs while the model works, notifies it, and lets it
    // read them at a checkpoint (inbox.mjs); workers adds worker sessions
    // the main session hands longer work to (tasks.mjs), and is the default.
    // Read at start only.
    scheduler: enumEnv('OV_SUPERAGENT_SCHEDULER', 'workers', ['legacy', 'inbox', 'workers']),
    // agents[].taskWorkerChoice: with the workers scheduler, whether the router
    // may ask a task's own runtime, model and effort (task_create). On unless
    // the manifest turns it off; off, they are not in the tool at all, and the
    // workers' settings decide.
    taskWorkerChoice: boolEnv('OV_SUPERAGENT_TASK_WORKER_CHOICE', true),
    // Whether a new instance gets to know its owner (onboarding.mjs): auto
    // on a Lark instance that reads as the owner; off never; on also with
    // another Connector (tests) or on an instance used before (trying it
    // out). Decided once, at the first start with this version.
    onboarding: enumEnv('OV_SUPERAGENT_ONBOARDING', 'auto', ['auto', 'on', 'off']),
    // Worker turns running at once, plus how many more only a follow-up to
    // an existing task may take (tasks.mjs, whose built-in WORKER_SLOTS /
    // RESERVED_SLOTS these defaults must equal; worker-settings.mjs
    // MAX_WORKER_SLOTS bounds both). Persisted slot settings override them for one
    // instance.
    workerSlots: intEnv('OV_SUPERAGENT_WORKER_SLOTS', 3, { min: 1, max: 64 }),
    workerReservedSlots: intEnv('OV_SUPERAGENT_WORKER_RESERVED_SLOTS', 1, { min: 0, max: 64 }),
    // Directories of ended worker tasks (<workspace>/tasks): dependency
    // folders are deleted after the first number of days, the whole directory
    // and its worker sessions after the second; past the budget (GB) the
    // oldest go first. 0 turns each off.
    taskDirPruneDays: intEnv('OV_SUPERAGENT_TASK_DIR_PRUNE_DAYS', 3, { min: 0, max: 3_650 }),
    taskDirRemoveDays: intEnv('OV_SUPERAGENT_TASK_DIR_REMOVE_DAYS', 14, { min: 0, max: 3_650 }),
    taskDirBudgetGb: intEnv('OV_SUPERAGENT_TASK_DIR_BUDGET_GB', 20, { min: 0, max: 1_000_000 }),
    // A task waiting for a person's answer with nothing for this many days
    // leaves the working set the router's task hints draw on: only a reply
    // to its messages, its thread or its id still finds it. 0 turns it off.
    taskDormantDays: intEnv('OV_SUPERAGENT_TASK_DORMANT_DAYS', 5, { min: 0, max: 3_650 }),
    // agents[].larkMessageAccess: `bot` keeps every Lark read (history and
    // search) inside the chats the bot has joined, read as the bot.
    larkMessageAccess: enumEnv('OV_SUPERAGENT_LARK_MESSAGE_ACCESS', 'owner', ['owner', 'bot']),
    // agents[].privacyConsent.capabilities: what the owner switched on at
    // setup (conversation-policy.mjs ownerAllows); null for an instance set up before the question.
    privacyConsent: jsonStringArrayEnv('OV_SUPERAGENT_PRIVACY_CONSENT_JSON', null),
    // agents[].larkOwnerOpenId: the owner of a bot-only instance, which has no
    // user login to tell them by (setup keeps who confirmed the app's scan).
    larkOwnerOpenId: openIdEnv('OV_SUPERAGENT_LARK_OWNER_OPEN_ID'),
    // agents[].larkVoiceExactDuration: a voice message's length comes from the
    // upload's own `duration`, which lark-cli computes and rounds up to whole
    // seconds. On, the daemon uploads the Ogg Opus itself with the exact
    // milliseconds and sends the file key, at the cost of one more CLI call.
    larkVoiceExactDuration: boolEnv('OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION', false),
    // agents[].larkVoiceFileFallback: audio that cannot become a voice message
    // (no ffmpeg, or a container it cannot read) is sent as a file attachment
    // instead of failing the delivery. Off, it is an error.
    larkVoiceFileFallback: boolEnv('OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK', false),
    // Opt-in per instance (agents[].meetingNotes), on one instance at most:
    // the owner's Feishu/Lark meeting notes are stored in OV.
    meetingNotes: boolEnv('OV_SUPERAGENT_MEETING_NOTES', false) && connectors.includes('lark'),
    historyLimit: intEnv('OV_SUPERAGENT_HISTORY_LIMIT', 30, { min: 0, max: 200 }),
    // Replies to bot messages in one chat/thread with no person writing there
    // before the safety fuse holds further ones; 0 turns the fuse off.
    botReplyFuse: intEnv('OV_SUPERAGENT_BOT_REPLY_FUSE', 20, { min: 0, max: 1_000 }),
    retentionMs: intEnv('OV_SUPERAGENT_RETENTION_MS', 7_776_000_000, { min: 86_400_000 }),
    dryRun: boolEnv('OV_SUPERAGENT_DRY_RUN', false),
  };
}

export function publicConfig(config) {
  return {
    projectDir: config.projectDir,
    dataDir: config.dataDir,
    workspace: config.workspace,
    host: config.host,
    port: config.port,
    httpEnabled: config.httpEnabled,
    channel: config.channel,
    connectors: config.connectors,
    dryRun: config.dryRun,
  };
}
