// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

'use strict';

const fs = require('node:fs');
const { versions: dshVersions, managedDshBin } = require('./managed-dsh.cjs');
const { validateWorkerProfiles } = require('./packages/daemon/src/worker-profiles.mjs');
const { homeDir, systemProxyEnv } = require('./packages/daemon/src/platform/index.mjs');
const path = require('node:path');

const INSTANCE_ID = /^[a-z][a-z0-9-]{0,31}$/;
// `all` is the upgrade target for every instance; superagent-console is the
// shared control-plane pm2 app (superagent-updater, and superagent-web, in releases
// before it), so these ids cannot name an instance.
const RESERVED_INSTANCE_IDS = Object.freeze(['all', 'console', 'web', 'updater']);
const CONTROL_ENV_MAX_BYTES = 262_144;
const DEPLOYMENT_MANIFEST_MAX_BYTES = 1_048_576;
const TOP_LEVEL_FIELDS = Object.freeze(['version', 'defaultInstance', 'env', 'agents']);
const DAEMON_ENV_FIELDS = Object.freeze([
  'LARK_CLI_BIN',
  'DWS_CLI_BIN',
  'CODEX_BIN',
  'TRAEX_BIN',
  'TRAECLI_BIN',
  'CLAUDE_BIN',
  'PI_BIN',
  'OPENCODE_BIN',
  'AGY_BIN',
  'DSH_BIN',
  'OV_SUPERAGENT_WEIXIN_LONG_POLL_TIMEOUT_MS',
  'OV_SUPERAGENT_LOG_LEVEL',
  'OV_SUPERAGENT_TEMP_DIR',
  'OV_SUPERAGENT_DRY_RUN',
  'OV_SUPERAGENT_IGNORED_SENDER_IDS',
  'OV_SUPERAGENT_SEND_TIMEOUT_MS',
  'OV_SUPERAGENT_OV_TOOL_TIMEOUT_MS',
  'OV_SUPERAGENT_SHUTDOWN_TIMEOUT_MS',
  'OV_SUPERAGENT_MAX_REPLY_CHARS',
  'OV_SUPERAGENT_MAX_EVENT_BYTES',
  'OV_SUPERAGENT_MAX_EVENT_AGE_MS',
  'OV_SUPERAGENT_IDLE_REACTION_AFTER_MS',
  'OV_SUPERAGENT_TIMER_OCCURRENCE_CHECK_DELAY_MS',
  'OV_SUPERAGENT_TIMER_STORAGE',
  'OV_SUPERAGENT_COMPACT_TOOLS',
  'OV_SUPERAGENT_RETENTION_MS',
  'OV_SUPERAGENT_TASK_DIR_PRUNE_DAYS',
  'OV_SUPERAGENT_TASK_DIR_REMOVE_DAYS',
  'OV_SUPERAGENT_TASK_DIR_BUDGET_GB',
  'OV_SUPERAGENT_TASK_DORMANT_DAYS',
  'OV_SUPERAGENT_WORKER_SLOTS',
  'OV_SUPERAGENT_WORKER_RESERVED_SLOTS',
  'OV_SUPERAGENT_ONBOARDING',
  'OV_SUPERAGENT_CODEX_EFFORT',
  'OV_SUPERAGENT_TRAEX_EFFORT',
  'OV_SUPERAGENT_CLAUDE_EFFORT',
  'OV_SUPERAGENT_PI_EFFORT',
  'OV_SUPERAGENT_COPILOT_EFFORT',
  'OV_SUPERAGENT_DROID_EFFORT',
  'OV_SUPERAGENT_DEERFLOW_EFFORT',
  'OV_SUPERAGENT_DEERFLOW_SUBAGENTS',
  'OV_SUPERAGENT_DEERFLOW_RECURSION_LIMIT',
  'DEERFLOW_BIN',
  'DEERFLOW_PYTHON',
  'DEERFLOW_CONFIG',
  'DEERFLOW_EXTENSIONS_CONFIG',
  'DEER_FLOW_CONFIG_PATH',
  'DEER_FLOW_EXTENSIONS_CONFIG_PATH',
  'DF_BASH_SANDBOX',
  'OV_SUPERAGENT_QODER_MCP_CONFIG',
  'OV_SUPERAGENT_QODER_SITE',
  'QODER_BIN',
  'QODERCLI_PATH',
  'QODERCN_CONFIG_DIR',
  'QODER_CONFIG_DIR',
  'FALLBACK_MODEL',
  'OV_SUPERAGENT_PRIMARY_RUNTIME',
  'OV_SUPERAGENT_FALLBACK_RUNTIME',
  'OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS',
  'OV_SUPERAGENT_HISTORY_LIMIT',
]);
// Read from the operator environment only: forwarded to the daemon and console
// processes, but never accepted from the deployment manifest. DSH owns its model
// configuration (`ovsa dsh model`, the instance's DSH settings document), so a
// manifest copy would be a second source that only some callers ever read.
// The binary path is *not* here: `DSH_BIN` is a deployment fact like every other
// runtime's `*_BIN`, so it stays in DAEMON_ENV_FIELDS.
const DAEMON_SHELL_ENV_FIELDS = Object.freeze([
  'OV_SUPERAGENT_DSH_EFFORT',
]);
// Secrets may flow from the operator environment into daemon/console PM2
// processes, but are deliberately excluded from the deployment manifest.
const DAEMON_SECRET_ENV_FIELDS = Object.freeze([
  'QODERCN_PERSONAL_ACCESS_TOKEN',
  'QODER_PERSONAL_ACCESS_TOKEN',
  'ARK_API_KEY',
  // Pi's providers (pi-ai) read their key from the child
  // environment. They may come from the operator environment or ~/.ov-superagent/secrets
  // but never from the deployment manifest.
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  // Alibaba Bailian, for a listen judge on its System One endpoint.
  'DASHSCOPE_API_KEY',
  // A listen judge at a provider that has no variable of its own here.
  'LISTEN_JUDGE_API_KEY',
  // Claude Code on an Anthropic-compatible endpoint (a gateway, Ollama,
  // OpenRouter) instead of the Anthropic login: the URL travels with its token.
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
]);
// Where a host reaches the internet through a proxy. These describe the machine
// an instance runs on, not one deployment, so they come from the operator's
// environment (or the Windows system proxy, system-proxy.mjs) and are never
// read from the manifest, which can be copied between machines.
const PROXY_URL_FIELDS = Object.freeze([
  'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy',
]);
const DAEMON_PROXY_ENV_FIELDS = Object.freeze([
  ...PROXY_URL_FIELDS,
  // The catch-all some tools use; Node does not read it, so it stands for
  // both protocols below when it names a proxy Node can use.
  'ALL_PROXY', 'all_proxy',
  'NO_PROXY', 'no_proxy',
  // Node's own switch for reading them; set for the daemon below unless the
  // operator chose a value.
  'NODE_USE_ENV_PROXY',
]);
// The daemon, the console and every runtime it starts also reach each other
// and OpenViking on loopback, which a proxy must not carry. These join NO_PROXY
// whenever a proxy is configured.
const LOOPBACK_NO_PROXY = Object.freeze(['localhost', '127.0.0.1', '::1']);
const DAEMON_PROCESS_ENV_FIELDS = Object.freeze([
  ...DAEMON_ENV_FIELDS,
  ...DAEMON_SHELL_ENV_FIELDS,
  ...DAEMON_SECRET_ENV_FIELDS,
  ...DAEMON_PROXY_ENV_FIELDS,
]);
const AGENT_FIELDS = Object.freeze([
  'id',
  'displayName',
  'channel',
  'connectors',
  'externalConnectors',
  'profile',
  'larkMessageAccess',
  'larkOwnerOpenId',
  'larkVoiceExactDuration',
  'larkVoiceFileFallback',
  'port',
  'dataDir',
  'tempDir',
  'workspace',
  'ovConfig',
  'ovAutoRecall',
  'ovSkillRecall',
  'soulUri',
  'groupAddressedOnly',
  'scheduler',
  'taskWorkerChoice',
  'taskProgress',
  'workerProfiles',
  'model',
  'primaryRuntime',
  'fallbackRuntime',
  'fallbackReturnAfterMs',
  'dshVersion',
  'dshHomeMode',
  'dshSkillRoots',
  'dwsAuthMode',
  'meetingNotes',
  'emailAccounts',
  'privacyConsent',
  'listenJudge',
]);
// The roles shipped with the release (packages/daemon/agent/roles/<name>.md),
// which setup can seed the instance's soul in OpenViking with.
const ROLE_PRESETS = Object.freeze(['colleague', 'qa']);
// agents[].larkMessageAccess: `owner` adds the owner's user access to the
// bot's; `bot` has no user access, only what is shared with the app and the
// chats the bot has joined.
const LARK_MESSAGE_ACCESS = Object.freeze(['owner', 'bot']);
// agents[].privacyConsent: what the owner agreed to at setup, after reading
// what each capability exposes. `version` is the disclaimer they read; a newer
// PRIVACY_CONSENT_VERSION makes setup (and start) ask again. `capabilities`
// are the ones switched on, from PRIVACY_CAPABILITIES. An instance without it
// predates the question and keeps the behaviour it always had.
const PRIVACY_CONSENT_VERSION = 1;
const PRIVACY_CAPABILITIES = Object.freeze([
  // Search and read chat history with the owner's identity (search_messages,
  // as: "user"); off, reads stay in the chats the bot has joined.
  'ownerMessages',
  // Read and search documents, wiki and Base with the owner's identity.
  'ownerDocs',
  // Read the owner's calendar and look people up as the owner.
  'ownerCalendar',
  // Give a group read access to a document when posting its link there.
  'linkAutoGrant',
]);

// agents[].soulUri: where the instance's soul is kept (a viking:// address or an
// absolute local file path). Setup pins it for each instance; manifests made
// from before the uppercase default may omit it and use the former
// viking://~/memories/soul.md. Automatic legacy selection is temporary and
// will be removed no later than 2027-03-31; explicit soulUri stays configurable.
const SOUL_URI = /^viking:\/\/[^\s%\\?#]+$/;
// How inputs reach the model (agents[].scheduler). legacy: every input goes
// into the running turn as soon as it arrives. inbox: while the model works,
// inputs wait and it gets a notice; it reads them, oldest first, at a
// checkpoint (message_check), or they start the next turn. workers: the inbox,
// and the main session hands longer work to worker sessions (tasks). An
// instance without the field runs workers.
const SCHEDULERS = Object.freeze(['legacy', 'inbox', 'workers']);
// Each mailbox is its own email Connector instance; the id is how the model
// and the logs tell them apart.
const EMAIL_INSTANCE_ID = /^email-[a-z0-9][a-z0-9-]{0,39}$/;
// agents[].listenJudge: the small model the `smart` listen level asks whether a
// quiet batch of group lines should wake the agent. In the manifest, not in
// listen.json, because the agent can write listen.json. Each api's defaults:
// `path` is what the adapter appends to baseUrl. chat starts on Ark too; its
// `body` is added to the request and turns thinking off, since a model that
// thinks first does not answer within the judge's timeout. The manifest's
// body replaces it.
const LISTEN_JUDGE_APIS = Object.freeze({
  systemone: Object.freeze({ path: '/systemone', baseUrl: 'https://ark.cn-beijing.volces.com/api/v1', keyEnv: 'ARK_API_KEY' }),
  decisions: Object.freeze({ path: '/decisions', baseUrl: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' }),
  chat: Object.freeze({
    path: '/chat/completions', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', keyEnv: 'ARK_API_KEY',
    body: Object.freeze({ thinking: Object.freeze({ type: 'disabled' }) }),
  }),
});
const LISTEN_JUDGE_THRESHOLD = 0.5;
// The key reaches the daemon the way runtime provider keys do (the operator
// environment or secrets.env), so it can only be one of those variables.
const LISTEN_JUDGE_KEY_ENV = Object.freeze(DAEMON_SECRET_ENV_FIELDS.filter((name) => /_(API_KEY|AUTH_TOKEN)$/.test(name)));

function resolveDeploymentManifestPath(env = process.env) {
  env = env ?? process.env;
  const override = typeof env.OV_SUPERAGENT_CONFIG === 'string'
    ? env.OV_SUPERAGENT_CONFIG.trim()
    : '';
  if (override) {
    if (!path.isAbsolute(override)) {
      throw new Error('OV_SUPERAGENT_CONFIG must be an absolute path');
    }
    return path.normalize(override);
  }
  const home = typeof homeDir(env) === 'string' ? homeDir(env).trim() : '';
  if (!home || !path.isAbsolute(home)) throw new Error('HOME must be an absolute path');
  return path.join(path.normalize(home), '.ov-superagent', 'config.json');
}

// Secrets (DAEMON_SECRET_ENV_FIELDS) are deliberately kept out of config.json
// so they never land in a file meant to be inspected/versioned. This sibling file
// is the deterministic fallback: whoever runs `pm2 restart`/`ovsa upgrade`
// no longer needs the secret exported in their own shell for it to take effect.
function resolveSecretsFilePath(env = process.env) {
  env = env ?? process.env;
  const override = typeof env.OV_SUPERAGENT_SECRETS_FILE === 'string'
    ? env.OV_SUPERAGENT_SECRETS_FILE.trim()
    : '';
  if (override) {
    if (!path.isAbsolute(override)) {
      throw new Error('OV_SUPERAGENT_SECRETS_FILE must be an absolute path');
    }
    return path.normalize(override);
  }
  const home = typeof homeDir(env) === 'string' ? homeDir(env).trim() : '';
  if (!home || !path.isAbsolute(home)) return null;
  return path.join(path.normalize(home), '.ov-superagent', 'secrets.env');
}

function loadSecretsFile(env = process.env, fields = DAEMON_SECRET_ENV_FIELDS) {
  const secretsPath = resolveSecretsFilePath(env);
  if (!secretsPath) return {};
  let raw;
  try { raw = fs.readFileSync(secretsPath, 'utf8'); } catch { return {}; }
  const allowed = new Set(fields);
  const result = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!allowed.has(key)) continue;
    result[key] = trimmed.slice(eq + 1).trim();
  }
  return result;
}

// A field this release does not know is skipped and reported, never fatal: a
// manifest written for another release (or naming a retired setting) still
// loads. Known fields stay strictly validated.
function ignoreUnknownFields(value, allowed, prefix, ignored) {
  const allowedSet = new Set(allowed);
  for (const name of Object.keys(value)) {
    if (!allowedSet.has(name)) ignored.push(`${prefix}${name}`);
  }
}

function manifestString(value, name, { maxLength = 128 } = {}) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} is required`);
  const normalized = value.trim();
  if (normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error(`${name} is invalid`);
  }
  return normalized;
}

// Only paths a manifest declares itself keep POSIX semantics when a manifest
// written for a POSIX deployment is read on Windows; resolving them with the
// host rules would produce a `C:\root...`. A path this process derives locally
// (the OpenViking plugin state, a lock file) is joined with the host's rules.
const POSIX_MANIFEST_FIELDS = Object.freeze(['dataDir', 'tempDir', 'workspace', 'ovConfig', 'config']);

function manifestAbsolutePath(value, name) {
  const normalized = manifestString(value, name, { maxLength: 4096 });
  if (!path.isAbsolute(normalized)) throw new Error(`${name} must be an absolute path`);
  const field = name.slice(name.lastIndexOf('.') + 1);
  return POSIX_MANIFEST_FIELDS.includes(field) && normalized.startsWith('/')
    ? path.posix.normalize(normalized)
    : path.normalize(normalized);
}

function optionalManifestString(value, name) {
  if (value === undefined || value === null) return null;
  return manifestString(value, name);
}

// Retired per-runtime model variables. Each was read only while the instance's
// `model` named its runtime without a model, and only until /model or a runtime
// switch stored one, so the same manifest could start on different models.
// `"model": "<runtime>:<model>"` says the same thing, and it is what a restart
// compares to decide whether the configured model changed. A value the
// manifest's `env` still sets for an instance's own runtime is folded into that
// instance's model here; any other is reported as ignored.
// TODO(2027-03-31): Remove the fold no later than this date.
const RETIRED_RUNTIME_MODEL_ENV = Object.freeze({
  claude: 'OV_SUPERAGENT_CLAUDE_MODEL',
  pi: 'OV_SUPERAGENT_PI_MODEL',
  opencode: 'OV_SUPERAGENT_OPENCODE_MODEL',
  agy: 'OV_SUPERAGENT_AGY_MODEL',
  qoder: 'OV_SUPERAGENT_QODER_MODEL',
  copilot: 'OV_SUPERAGENT_COPILOT_MODEL',
  droid: 'OV_SUPERAGENT_DROID_MODEL',
  deerflow: 'OV_SUPERAGENT_DEERFLOW_MODEL',
});
// The spellings that name those runtimes (runtime-catalog.mjs). Each also
// names its runtime alone, as setup writes it (`agy`), except `claude`, which
// only does as `claude:`.
const RETIRED_MODEL_RUNTIME_ALIASES = Object.freeze({
  claude: ['claude'],
  pi: ['pi'],
  opencode: ['opencode'],
  agy: ['agy', 'antigravity'],
  qoder: ['qoder', 'qodercli', 'qoderclicn', 'qcn'],
  copilot: ['copilot', 'github-copilot'],
  droid: ['droid', 'factory-droid'],
  deerflow: ['deerflow', 'deer-flow'],
});

// `model` with a retired variable folded in, when `model` names only that
// variable's runtime and nothing else picks the runtime, or null. The spelling
// of the runtime is kept (`qcn` stays Qoder CN).
function foldRetiredRuntimeModel(model, primaryRuntime, manifestEnv) {
  const raw = model.trim();
  const colon = raw.indexOf(':');
  if (colon >= 0 && raw.slice(colon + 1).trim()) return null;
  const alias = colon < 0 ? raw : raw.slice(0, colon);
  const runtime = Object.keys(RETIRED_MODEL_RUNTIME_ALIASES)
    .find((id) => RETIRED_MODEL_RUNTIME_ALIASES[id].includes(alias) && (colon >= 0 || id !== 'claude'));
  if (!runtime || (primaryRuntime && primaryRuntime !== runtime)) return null;
  const key = RETIRED_RUNTIME_MODEL_ENV[runtime];
  const value = typeof manifestEnv?.[key] === 'string' ? manifestEnv[key].trim() : '';
  const folded = `${alias}:${value}`;
  if (!value || folded.length > 128 || /[\u0000-\u001f\u007f]/.test(folded)) return null;
  return { model: folded, key };
}

// An unknown key is dropped, never passed on: this list is also what reaches
// the daemon and pm2 process environments.
function parseDaemonEnv(value, ignored) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('deployment manifest env must be an object');
  }
  const allowed = new Set(DAEMON_ENV_FIELDS);
  const result = {};
  for (const [key, envValue] of Object.entries(value)) {
    if (!allowed.has(key)) {
      ignored.push(`env.${key}`);
      continue;
    }
    if (typeof envValue !== 'string') throw new Error(`deployment manifest env.${key} must be a string`);
    if (envValue.length > 4096 || /[\u0000-\u001f\u007f]/.test(envValue)) {
      throw new Error(`deployment manifest env.${key} is invalid`);
    }
    result[key] = envValue;
  }
  return Object.freeze(result);
}

const BUILTIN_CONNECTORS = Object.freeze(['lark', 'weixin', 'email', 'telegram', 'slack', 'qq', 'onebot', 'dingtalk']);
const BUILTIN_CHANNELS = Object.freeze(['lark', 'weixin', 'telegram', 'slack', 'qq', 'onebot']);
// Internal event sources. `timer` is how a reminder is delivered; an external
// program must not take that name and inherit its exemptions.
const RESERVED_CONNECTOR_IDS = Object.freeze(['timer']);
const EXTERNAL_CONNECTOR_ID = /^[a-z][a-z0-9-]{0,63}$/;

// The operator's rules for one external IM. The path is checked here so a typo
// fails in the manifest, not as a bare read error while the runtime starts.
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

// A Connector the operator supplies: an absolute command that speaks protocol
// 0.2. Its id is listed in `connectors` like a built-in one.
function manifestExternalConnectors(value, label, ignored) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const ids = new Set();
  return value.map((entry, index) => {
    const entryLabel = `${label}[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${entryLabel} must be an object`);
    ignoreUnknownFields(entry, ['id', 'command', 'args', 'prompt'], `${entryLabel}.`, ignored);
    const id = manifestString(entry.id, `${entryLabel}.id`, { maxLength: 64 });
    if (!EXTERNAL_CONNECTOR_ID.test(id)) throw new Error(`${entryLabel}.id is invalid`);
    if (BUILTIN_CONNECTORS.includes(id)) throw new Error(`${entryLabel}.id must not reuse a built-in connector`);
    if (RESERVED_CONNECTOR_IDS.includes(id)) throw new Error(`${entryLabel}.id is reserved`);
    if (ids.has(id)) throw new Error(`${label} has two connectors called ${id}`);
    ids.add(id);
    const command = manifestAbsolutePath(entry.command, `${entryLabel}.command`);
    let args = [];
    if (entry.args !== undefined) {
      if (!Array.isArray(entry.args) || entry.args.length > 16) throw new Error(`${entryLabel}.args is invalid`);
      args = entry.args.map((arg, argIndex) => manifestString(arg, `${entryLabel}.args[${argIndex}]`, { maxLength: 256 }));
    }
    const prompt = entry.prompt == null ? null : manifestAbsolutePath(entry.prompt, `${entryLabel}.prompt`);
    if (prompt !== null) readablePromptFile(prompt, `${entryLabel}.prompt`);
    return Object.freeze({ id, command, args: Object.freeze(args), prompt });
  });
}

function parseAgent(value, index, ignored) {
  const label = `agents[${index}]`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  ignoreUnknownFields(value, AGENT_FIELDS, `${label}.`, ignored);
  const id = manifestString(value.id, `${label}.id`);
  if (!INSTANCE_ID.test(id) || RESERVED_INSTANCE_IDS.includes(id)) {
    throw new Error(`${label}.id must match ${INSTANCE_ID} and cannot be ${RESERVED_INSTANCE_IDS.join(', ')}`);
  }
  if (!Number.isSafeInteger(value.port) || value.port < 1 || value.port > 65535) {
    throw new Error(`${label}.port must be an integer between 1 and 65535`);
  }
  const model = manifestString(value.model, `${label}.model`);
  const runtimeIds = ['codex', 'traex', 'claude', 'pi', 'opencode', 'agy', 'dsh', 'copilot', 'droid', 'qoder', 'deerflow'];
  for (const field of ['primaryRuntime', 'fallbackRuntime']) {
    if (value[field] !== undefined && !runtimeIds.includes(value[field])) throw new Error(`${label}.${field} must name a supported runtime`);
  }
  if (value.fallbackReturnAfterMs !== undefined
    && (!Number.isSafeInteger(value.fallbackReturnAfterMs) || value.fallbackReturnAfterMs < 0 || value.fallbackReturnAfterMs > 86_400_000)) {
    throw new Error(`${label}.fallbackReturnAfterMs must be an integer between 0 and 86400000`);
  }
  const externalConnectors = manifestExternalConnectors(value.externalConnectors, `${label}.externalConnectors`, ignored);
  const externalIds = new Set(externalConnectors.map((item) => item.id));
  let connectors = null;
  if (value.connectors !== undefined) {
    if (!Array.isArray(value.connectors) || value.connectors.length === 0) {
      throw new Error(`${label}.connectors must be a non-empty array`);
    }
    connectors = [...new Set(value.connectors.map((connector, connectorIndex) => (
      manifestString(connector, `${label}.connectors[${connectorIndex}]`, { maxLength: 64 })
    )))];
    if (connectors.length !== value.connectors.length
      || connectors.some((connector) => !BUILTIN_CONNECTORS.includes(connector) && !externalIds.has(connector))) {
      throw new Error(`${label}.connectors must contain unique built-in connectors or externalConnectors ids`);
    }
  }
  // The primary IM: where notices to the owner go. A mailbox is never one.
  const channel = value.channel === undefined
    ? (connectors?.find((connector) => connector !== 'email' && connector !== 'dingtalk') ?? 'lark')
    : manifestString(value.channel, `${label}.channel`);
  if (channel === 'dingtalk') {
    throw new Error(`${label}.channel requires an owner-capable IM; add dingtalk to connectors as a secondary channel`);
  }
  if (!BUILTIN_CHANNELS.includes(channel) && !externalIds.has(channel)) {
    throw new Error(`${label}.channel must be a built-in IM or an external connector`);
  }
  connectors ??= [channel];
  if (!connectors.includes(channel)) {
    throw new Error(`${label}.connectors must include ${label}.channel`);
  }
  if (externalConnectors.some((item) => !connectors.includes(item.id))) {
    throw new Error(`${label}.externalConnectors is not listed in ${label}.connectors`);
  }
  const emailAccounts = manifestEmailAccounts(value.emailAccounts, `${label}.emailAccounts`, ignored);
  if (connectors.includes('email') !== (emailAccounts.length > 0)) {
    throw new Error(`${label}.emailAccounts and the email connector must be configured together`);
  }
  // The lark-cli profile belongs to the lark connector; other instances have none.
  if (!connectors.includes('lark') && value.profile !== undefined) {
    throw new Error(`${label}.profile is only used by the lark connector`);
  }
  // Whether the bot also has the owner's user access (the default) or only its
  // own. Chosen when the app is connected; the permissions it asks for follow it.
  if (!connectors.includes('lark') && value.larkMessageAccess !== undefined) {
    throw new Error(`${label}.larkMessageAccess is only used by the lark connector`);
  }
  if (value.larkMessageAccess !== undefined && !LARK_MESSAGE_ACCESS.includes(value.larkMessageAccess)) {
    throw new Error(`${label}.larkMessageAccess must be ${LARK_MESSAGE_ACCESS.join(' or ')}`);
  }
  // The owner of a bot-only bot, which has no user login to tell them by.
  if (!connectors.includes('lark') && value.larkOwnerOpenId !== undefined) {
    throw new Error(`${label}.larkOwnerOpenId is only used by the lark connector`);
  }
  if (value.larkOwnerOpenId !== undefined
    && (typeof value.larkOwnerOpenId !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(value.larkOwnerOpenId))) {
    throw new Error(`${label}.larkOwnerOpenId must be a Feishu/Lark open_id (ou_...)`);
  }
  // The two voice-message trade-offs a deployment can pick (see
  // agent/lark-message-formats.md): how a voice bubble gets its length, and
  // what happens to audio that cannot be turned into one.
  for (const key of ['larkVoiceExactDuration', 'larkVoiceFileFallback']) {
    if (!connectors.includes('lark') && value[key] !== undefined) {
      throw new Error(`${label}.${key} is only used by the lark connector`);
    }
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      throw new Error(`${label}.${key} must be a boolean`);
    }
  }
  if (value.ovAutoRecall !== undefined && typeof value.ovAutoRecall !== 'boolean') {
    throw new Error(`${label}.ovAutoRecall must be a boolean`);
  }
  if (value.ovSkillRecall !== undefined && typeof value.ovSkillRecall !== 'boolean') {
    throw new Error(`${label}.ovSkillRecall must be a boolean`);
  }
  if (value.soulUri != null && (typeof value.soulUri !== 'string'
    || !(SOUL_URI.test(value.soulUri) || path.isAbsolute(value.soulUri)))) {
    throw new Error(`${label}.soulUri must be a viking:// address or an absolute file path`);
  }
  if (value.groupAddressedOnly !== undefined && typeof value.groupAddressedOnly !== 'boolean') {
    throw new Error(`${label}.groupAddressedOnly must be a boolean`);
  }
  if (value.scheduler !== undefined && !SCHEDULERS.includes(value.scheduler)) {
    throw new Error(`${label}.scheduler must be ${SCHEDULERS.join(' or ')}`);
  }
  if (value.taskWorkerChoice !== undefined && typeof value.taskWorkerChoice !== 'boolean') {
    throw new Error(`${label}.taskWorkerChoice must be a boolean`);
  }
  if (value.taskProgress !== undefined && typeof value.taskProgress !== 'boolean') {
    throw new Error(`${label}.taskProgress must be a boolean`);
  }
  if (value.meetingNotes !== undefined && typeof value.meetingNotes !== 'boolean') {
    throw new Error(`${label}.meetingNotes must be a boolean`);
  }
  if (value.meetingNotes && !connectors.includes('lark')) {
    throw new Error(`${label}.meetingNotes requires the lark connector`);
  }
  // Meeting notes are read as the owner; a bot-only instance has no user access.
  if (value.meetingNotes && value.larkMessageAccess === 'bot') {
    throw new Error(`${label}.meetingNotes needs the owner's user access, which larkMessageAccess bot does not have`);
  }
  const privacyConsent = manifestPrivacyConsent(value.privacyConsent, `${label}.privacyConsent`, ignored);
  const listenJudge = manifestListenJudge(value.listenJudge, `${label}.listenJudge`, ignored);
  const dwsAuthMode = value.dwsAuthMode ?? 'isolated';
  if (!['isolated', 'shared'].includes(dwsAuthMode)) {
    throw new Error(`${label}.dwsAuthMode must be isolated or shared`);
  }
  const dshVersion = value.dshVersion ?? null;
  if (dshVersion !== null && !dshVersions.some(row => row.version === dshVersion)) {
    throw new Error(`${label}.dshVersion is not a tested DSH version in this release`);
  }
  const dshHomeMode = value.dshHomeMode ?? 'isolated';
  if (!['isolated', 'shared'].includes(dshHomeMode)) {
    throw new Error(`${label}.dshHomeMode must be isolated or shared`);
  }
  if (dshVersion && dshHomeMode !== 'isolated') throw new Error(`${label}.dshVersion requires isolated DSH configuration`);
  const dshSkillRoots = value.dshSkillRoots ?? (dshHomeMode === 'shared'
    ? ['workspace-dsh', 'project-agents', 'host-agents', 'host-dsh']
    : ['workspace-dsh', 'project-agents', 'data-dsh', 'data-agents']);
  const allowedSkillRoots = new Set(dshHomeMode === 'shared'
    ? ['workspace-dsh', 'project-agents', 'host-agents', 'host-dsh']
    : ['workspace-dsh', 'project-agents', 'host-agents', 'host-dsh', 'data-dsh', 'data-agents']);
  if (!Array.isArray(dshSkillRoots)
    || dshSkillRoots.some(root => typeof root !== 'string' || !allowedSkillRoots.has(root))
    || new Set(dshSkillRoots).size !== dshSkillRoots.length) {
    throw new Error(`${label}.dshSkillRoots must contain unique skill root ids supported by ${dshHomeMode} mode`);
  }
  return Object.freeze({
    id,
    displayName: manifestString(value.displayName, `${label}.displayName`, { maxLength: 40 }),
    channel,
    connectors: Object.freeze(connectors),
    externalConnectors: Object.freeze(externalConnectors),
    profile: connectors.includes('lark') ? manifestString(value.profile, `${label}.profile`) : null,
    larkMessageAccess: connectors.includes('lark') ? value.larkMessageAccess ?? 'owner' : null,
    larkOwnerOpenId: connectors.includes('lark') ? value.larkOwnerOpenId ?? null : null,
    larkVoiceExactDuration: connectors.includes('lark') ? value.larkVoiceExactDuration ?? false : null,
    larkVoiceFileFallback: connectors.includes('lark') ? value.larkVoiceFileFallback ?? false : null,
    port: value.port,
    dataDir: manifestAbsolutePath(value.dataDir, `${label}.dataDir`),
    tempDir: value.tempDir == null ? null : manifestAbsolutePath(value.tempDir, `${label}.tempDir`),
    workspace: manifestAbsolutePath(value.workspace, `${label}.workspace`),
    ovConfig: manifestAbsolutePath(value.ovConfig, `${label}.ovConfig`),
    ovAutoRecall: value.ovAutoRecall ?? false,
    ovSkillRecall: value.ovSkillRecall ?? false,
    soulUri: value.soulUri ?? null,
    scheduler: value.scheduler ?? 'workers',
    // Whether the router may ask a task's own worker runtime, model and
    // effort (workers scheduler), when the owner names one. On unless the
    // manifest turns it off; setup does not ask it.
    taskWorkerChoice: value.taskWorkerChoice ?? true,
    // Whether workers' interim results may reach the requester mid-task
    // (workers scheduler; setup's 其他设置). Off unless turned on.
    taskProgress: value.taskProgress ?? false,
    workerProfiles: validateWorkerProfiles(value.workerProfiles, `${label}.workerProfiles`),
    // Legacy: when on, the daemon writes "*": "mention" into a listen.json
    // without "*" at start. Setup moves it into listen.json and drops it.
    // TODO(2027-03-01): Remove no later than this date, with OV_SUPERAGENT_GROUP_ADDRESSED_ONLY.
    groupAddressedOnly: value.groupAddressedOnly ?? false,
    model,
    primaryRuntime: value.primaryRuntime ?? null,
    fallbackRuntime: value.fallbackRuntime ?? null,
    fallbackReturnAfterMs: value.fallbackReturnAfterMs ?? null,
    dshVersion,
    dshHomeMode,
    dshSkillRoots: Object.freeze([...dshSkillRoots]),
    dwsAuthMode,
    meetingNotes: value.meetingNotes ?? false,
    emailAccounts: Object.freeze(emailAccounts),
    privacyConsent,
    listenJudge,
  });
}

// What is wrong with a judge baseUrl for `api`: 'url' when it is not an
// http(s) URL without query or fragment, 'path' when it already ends in the
// api's path (trailing slashes aside), or null. Setup asks the same.
function listenJudgeUrlProblem(value, api) {
  let url = null;
  try { url = new URL(value); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.search || url.hash) return 'url';
  return value.replace(/\/+$/, '').endsWith(LISTEN_JUDGE_APIS[api].path) ? 'path' : null;
}

// With each api's defaults applied, which is what the daemon receives.
function manifestListenJudge(value, label, ignored) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  ignoreUnknownFields(value, ['api', 'model', 'baseUrl', 'threshold', 'apiKeyEnv', 'body'], `${label}.`, ignored);
  if (typeof value.api !== 'string' || !Object.hasOwn(LISTEN_JUDGE_APIS, value.api)) {
    throw new Error(`${label}.api must be ${Object.keys(LISTEN_JUDGE_APIS).join(', ')}`);
  }
  const api = LISTEN_JUDGE_APIS[value.api];
  const model = manifestString(value.model, `${label}.model`);
  const baseUrl = value.baseUrl == null ? api.baseUrl
    : manifestString(value.baseUrl, `${label}.baseUrl`, { maxLength: 2048 }).replace(/\/+$/, '');
  const problem = listenJudgeUrlProblem(baseUrl, value.api);
  if (problem === 'url') throw new Error(`${label}.baseUrl must be an http(s) URL`);
  if (problem === 'path') throw new Error(`${label}.baseUrl must not end in ${api.path}, which is added to it`);
  // chat answers notify or ignore (1 or 0), not a probability to set a bar for.
  if (value.threshold != null && value.api === 'chat') throw new Error(`${label}.threshold is not used by api chat`);
  if (value.threshold != null && (typeof value.threshold !== 'number' || !(value.threshold > 0 && value.threshold <= 1))) {
    throw new Error(`${label}.threshold must be a number above 0 and at most 1`);
  }
  const apiKeyEnv = value.apiKeyEnv ?? api.keyEnv;
  if (!LISTEN_JUDGE_KEY_ENV.includes(apiKeyEnv)) throw new Error(`${label}.apiKeyEnv must be one of ${LISTEN_JUDGE_KEY_ENV.join(', ')}`);
  // Extra fields of the chat request, in place of the default one that turns
  // thinking off; the adapter's own fields win over them.
  if (value.body != null && value.api !== 'chat') throw new Error(`${label}.body is only for api chat`);
  if (value.body != null && (typeof value.body !== 'object' || Array.isArray(value.body))) throw new Error(`${label}.body must be an object`);
  const body = value.body ?? api.body;
  return Object.freeze({
    api: value.api, model, baseUrl, threshold: value.threshold ?? LISTEN_JUDGE_THRESHOLD, apiKeyEnv, ...(body ? { body } : {}),
  });
}

function manifestPrivacyConsent(value, label, ignored) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  ignoreUnknownFields(value, ['version', 'acceptedAt', 'capabilities'], `${label}.`, ignored);
  if (!Number.isInteger(value.version) || value.version < 1) throw new Error(`${label}.version must be a positive integer`);
  if (typeof value.acceptedAt !== 'string' || Number.isNaN(Date.parse(value.acceptedAt))) {
    throw new Error(`${label}.acceptedAt must be an ISO date`);
  }
  if (!Array.isArray(value.capabilities)
    || value.capabilities.some((entry) => !PRIVACY_CAPABILITIES.includes(entry))
    || new Set(value.capabilities).size !== value.capabilities.length) {
    throw new Error(`${label}.capabilities must contain unique values from ${PRIVACY_CAPABILITIES.join(', ')}`);
  }
  return Object.freeze({ version: value.version, acceptedAt: value.acceptedAt, capabilities: Object.freeze([...value.capabilities]) });
}


function manifestEmailAccounts(value, label, ignored) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const ids = new Set();
  return value.map((entry, index) => {
    const entryLabel = `${label}[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${entryLabel} must be an object`);
    ignoreUnknownFields(entry, ['id', 'config'], `${entryLabel}.`, ignored);
    const id = manifestString(entry.id, `${entryLabel}.id`, { maxLength: 46 });
    if (!EMAIL_INSTANCE_ID.test(id)) throw new Error(`${entryLabel}.id must be email-<name> in lowercase letters, digits and -`);
    if (ids.has(id)) throw new Error(`${label} has two mailboxes called ${id}`);
    ids.add(id);
    return Object.freeze({ id, config: manifestAbsolutePath(entry.config, `${entryLabel}.config`) });
  });
}

function assertUniqueAgentFields(agents) {
  for (const field of [
    'id',
    'profile',
    'port',
    'dataDir',
    'workspace',
    'ovConfig',
  ]) {
    const seen = new Set();
    for (const agent of agents) {
      if (agent[field] === null) continue;
      if (seen.has(agent[field])) throw new Error(`duplicate agent ${field}: ${agent[field]}`);
      seen.add(agent[field]);
    }
  }
  // Two watchers of one account file would report every mail twice.
  const accountFiles = new Set();
  for (const { config } of agents.flatMap((agent) => agent.emailAccounts)) {
    if (accountFiles.has(config)) throw new Error(`duplicate email account file: ${config}`);
    accountFiles.add(config);
  }
  // Each would store every meeting note of the owner again.
  const storingNotes = agents.filter((agent) => agent.meetingNotes).map((agent) => agent.id);
  if (storingNotes.length > 1) {
    throw new Error(`only one instance can store meeting notes; ${storingNotes.join(' and ')} both do`);
  }
}

function pathsOverlap(left, right) {
  const relative = path.relative(left, right);
  if (relative === '') return true;
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return true;
  const reverse = path.relative(right, left);
  return !reverse.startsWith('..') && !path.isAbsolute(reverse);
}

function assertIsolatedAgentStorage(agents) {
  const paths = agents.flatMap((agent, index) => [
    { name: `agents[${index}].dataDir`, value: agent.dataDir },
    { name: `agents[${index}].workspace`, value: agent.workspace },
    ...(agent.tempDir ? [{ name: `agents[${index}].tempDir`, value: agent.tempDir }] : []),
  ]);
  for (let leftIndex = 0; leftIndex < paths.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < paths.length; rightIndex += 1) {
      const left = paths[leftIndex];
      const right = paths[rightIndex];
      if (pathsOverlap(left.value, right.value)) {
        throw new Error(`agent storage paths overlap: ${left.name} and ${right.name}`);
      }
    }
  }
}

function loadDeploymentManifest(env) {
  env = env ?? process.env;
  const manifestPath = resolveDeploymentManifestPath(env);
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read deployment manifest ${manifestPath}: ${error.message}`);
  }
  if (Buffer.byteLength(raw) > DEPLOYMENT_MANIFEST_MAX_BYTES) {
    throw new Error(`deployment manifest exceeds ${DEPLOYMENT_MANIFEST_MAX_BYTES} bytes`);
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`deployment manifest must be valid JSON: ${manifestPath}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('deployment manifest must be an object');
  }
  const ignored = [];
  ignoreUnknownFields(value, TOP_LEVEL_FIELDS, '', ignored);
  if (value.version !== 1) throw new Error('deployment manifest version must be 1');
  if (!Array.isArray(value.agents) || value.agents.length === 0) {
    throw new Error('deployment manifest agents must be a non-empty array');
  }
  const defaultInstance = manifestString(value.defaultInstance, 'deployment manifest defaultInstance');
  const daemonEnv = parseDaemonEnv(value.env, ignored);
  const migrated = [];
  const agents = value.agents.map((agent, index) => {
    const parsed = parseAgent(agent, index, ignored);
    const fold = foldRetiredRuntimeModel(parsed.model, parsed.primaryRuntime, value.env);
    if (!fold) return parsed;
    migrated.push(Object.freeze({ field: `agents[${index}].model`, key: fold.key, from: parsed.model, to: fold.model }));
    return Object.freeze({ ...parsed, model: fold.model });
  });
  // A folded variable is still in effect, so it is not reported as ignored.
  for (const { key } of migrated) {
    const at = ignored.indexOf(`env.${key}`);
    if (at >= 0) ignored.splice(at, 1);
  }
  assertUniqueAgentFields(agents);
  assertIsolatedAgentStorage(agents);
  const deployment = Object.freeze({
    version: 1,
    defaultInstance,
    env: daemonEnv,
    agents: Object.freeze(agents),
    manifestPath,
    // Paths such as `env.OV_SUPERAGENT_OLD_SETTING` or `agents[0].oldField`, for a warning.
    ignoredFields: Object.freeze(ignored),
    // Retired per-runtime model variables folded into an instance's `model`,
    // for a warning that names the `model` to write instead.
    migratedFields: Object.freeze(migrated),
  });
  selectDeploymentAgent(deployment);
  return deployment;
}

function resolvedDeploymentDaemonEnv(deployment, sourceEnv = process.env) {
  const secrets = loadSecretsFile(sourceEnv);
  const env = Object.fromEntries(DAEMON_PROCESS_ENV_FIELDS.flatMap((key) => {
    if (typeof sourceEnv[key] === 'string') return [[key, sourceEnv[key]]];
    if (Object.hasOwn(deployment.env, key)) return [[key, deployment.env[key]]];
    if (Object.hasOwn(secrets, key)) return [[key, secrets[key]]];
    return [];
  }));
  return Object.freeze({ ...env, ...proxyEnv(sourceEnv) });
}

function deploymentDaemonEnvOverrides(sourceEnv = process.env) {
  const secrets = loadSecretsFile(sourceEnv);
  const env = Object.fromEntries(DAEMON_PROCESS_ENV_FIELDS.flatMap((key) => {
    if (typeof sourceEnv[key] === 'string') return [[key, sourceEnv[key]]];
    if (Object.hasOwn(secrets, key)) return [[key, secrets[key]]];
    return [];
  }));
  return Object.freeze({ ...env, ...proxyEnv(sourceEnv) });
}

// The proxy variables an instance's processes get, and the two settings that
// make them work with Node's own fetch:
//
// - `NODE_USE_ENV_PROXY=1` is what makes fetch read HTTP_PROXY/HTTPS_PROXY at
//   all (Node 22.21+, 24+; the release runs on Node 24). Without it the daemon
//   dialled out directly even with the variables set. An operator who set the
//   variable itself keeps their value, so `0` stays direct.
// - NO_PROXY gains the loopback names: once fetch honours a proxy it sends
//   every host through it, and the daemon's OpenViking, console and readiness
//   calls are on 127.0.0.1.
//
// A Windows host whose only proxy setting is the system proxy has no such
// variables to inherit, so they are read from the registry (system-proxy.mjs)
// instead. The operator's own variables win over it.
function proxyEnv(sourceEnv = process.env) {
  const env = {};
  for (const key of DAEMON_PROXY_ENV_FIELDS) {
    if (typeof sourceEnv[key] === 'string' && sourceEnv[key] !== '') env[key] = sourceEnv[key];
  }
  const configured = () => PROXY_URL_FIELDS.find((key) => env[key]);
  // ALL_PROXY is what tools that take socks name; Node has no socks proxy, so
  // it only counts when it is an http(s) URL, and then for both protocols.
  if (!configured()) {
    const all = String(env.ALL_PROXY ?? env.all_proxy ?? '').trim();
    if (/^https?:\/\//i.test(all)) env.HTTP_PROXY = env.HTTPS_PROXY = all;
  }
  if (!configured()) {
    for (const [key, value] of Object.entries(systemProxyEnv())) {
      if (env[key] === undefined) env[key] = value;
    }
  }
  if (!configured()) return env;
  if (env.NODE_USE_ENV_PROXY === undefined) env.NODE_USE_ENV_PROXY = '1';
  const listed = (value) => String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  const bypass = [...new Set([...listed(env.NO_PROXY), ...listed(env.no_proxy)])];
  const missing = LOOPBACK_NO_PROXY.filter((host) => !bypass.includes(host));
  if (missing.length) env.NO_PROXY = [...bypass, ...missing].join(',');
  return env;
}

function applyDeploymentDaemonEnv(env, deployment, sourceEnv = env) {
  Object.assign(env, resolvedDeploymentDaemonEnv(deployment, sourceEnv));
  return env;
}

function selectDeploymentAgent(deployment, id = deployment.defaultInstance) {
  const agent = deployment.agents.find((candidate) => candidate.id === id);
  if (!agent) throw new Error(`deployment instance is not configured: ${id}`);
  return agent;
}

// OpenViking SuperAgent owns OpenViking for the agents it runs: the daemon syncs the
// conversation and shows memory (ov-session-context.mjs, ov-recall.mjs), and
// the Core's openviking_* tools read and write it. The runtimes' own OpenViking
// plugins stay out: each runtime switches them off where it is launched
// (runtime-catalog.mjs, ovIsolation). These process variables are the second
// line for a plugin that loads anyway: they pin it to this instance's identity
// and keep it inert (no memory hooks, capture, recall, commit or takeover).
// They are this instance's process variables only, ranked above every file, so
// the owner's own Codex / Claude Code / Pi keep their settings.
//
// The plugins keep session state and a queue of unsent writes under the home
// directory, shared by every process of the OS user, so even an inert plugin
// gets its own directories under the instance's data directory.
function openVikingAgentEnv(agent) {
  // The OpenViking plugin state is local to the daemon that runs it, not a
  // directory named by the manifest: join it with the host's rules.
  const state = path.join(agent.dataDir, 'openviking');
  return {
    OPENVIKING_CLI_CONFIG_FILE: agent.ovConfig,
    OPENVIKING_CREDENTIAL_SOURCE: 'cli',
    OPENVIKING_MEMORY_ENABLED: '0',
    OPENVIKING_AUTO_RECALL: '0',
    OPENVIKING_AUTO_CAPTURE: '0',
    OPENVIKING_AUTO_COMMIT_ON_COMPACT: '0',
    OPENVIKING_TAKEOVER: '0',
    OPENVIKING_WORKSPACE_PEER: '0',
    OPENVIKING_RECALL_PEER_SCOPE: 'all',
    OPENVIKING_HOME: state,
    OPENVIKING_STATE_DIR: path.join(state, 'state'),
    OPENVIKING_HOOK_STATE_DIR: path.join(state, 'hook-state'),
    OPENVIKING_CODEX_STATE_DIR: path.join(state, 'codex-plugin-state'),
    OPENVIKING_PENDING_DIR: path.join(state, 'pending'),
    OPENVIKING_RECALL_LEDGER_DIR: path.join(state, 'recall-ledger'),
    OV_SUPERAGENT_OV_SKILL_RECALL: agent.ovSkillRecall ? 'true' : 'false',
  };
}

function applyDeploymentAgentEnv(env, deployment, requestedId) {
  const id = requestedId || (typeof env.OV_SUPERAGENT_INSTANCE_ID === 'string'
    ? env.OV_SUPERAGENT_INSTANCE_ID.trim()
    : '') || deployment.defaultInstance;
  const agent = selectDeploymentAgent(deployment, id);
  Object.assign(env, {
    OV_SUPERAGENT_INSTANCE_ID: agent.id,
    OV_SUPERAGENT_UPGRADE_TARGET: agent.id,
    OV_SUPERAGENT_AGENT_NAME: agent.displayName,
    OV_SUPERAGENT_PORT: String(agent.port),
    OV_SUPERAGENT_DATA_DIR: agent.dataDir,
    OV_SUPERAGENT_WORKSPACE: agent.workspace,
    OV_SUPERAGENT_MODEL: agent.model,
  });
  for (const [field, key] of [['primaryRuntime', 'OV_SUPERAGENT_PRIMARY_RUNTIME'], ['fallbackRuntime', 'OV_SUPERAGENT_FALLBACK_RUNTIME'], ['fallbackReturnAfterMs', 'OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS']]) {
    if (agent[field] !== null) env[key] = String(agent[field]);
    else if (deployment.env[key] !== undefined) env[key] = deployment.env[key];
    else delete env[key];
  }
  if (agent.tempDir) env.OV_SUPERAGENT_TEMP_DIR = agent.tempDir;
  if (agent.profile) {
    env.OV_SUPERAGENT_LARK_PROFILE = agent.profile;
    env.LARKSUITE_CLI_PROFILE = agent.profile;
    env.OV_SUPERAGENT_LARK_MESSAGE_ACCESS = agent.larkMessageAccess;
  } else {
    delete env.OV_SUPERAGENT_LARK_PROFILE;
    delete env.LARKSUITE_CLI_PROFILE;
    delete env.OV_SUPERAGENT_LARK_MESSAGE_ACCESS;
  }
  // Set or removed, so another instance's owner never leaks in.
  if (agent.larkOwnerOpenId) env.OV_SUPERAGENT_LARK_OWNER_OPEN_ID = agent.larkOwnerOpenId;
  else delete env.OV_SUPERAGENT_LARK_OWNER_OPEN_ID;
  // Always set, so neither the shell nor another instance's value leaks in.
  if (agent.profile) {
    env.OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION = agent.larkVoiceExactDuration ? 'true' : 'false';
    env.OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK = agent.larkVoiceFileFallback ? 'true' : 'false';
  } else {
    delete env.OV_SUPERAGENT_LARK_VOICE_EXACT_DURATION;
    delete env.OV_SUPERAGENT_LARK_VOICE_FILE_FALLBACK;
  }
  Object.assign(env, openVikingAgentEnv(agent));
  // Always set, so neither the shell nor another instance's value leaks in.
  env.OV_SUPERAGENT_OV_AUTO_RECALL = agent.ovAutoRecall ? 'true' : 'false';
  // TODO(2027-03-01): Remove no later than this date, with the field: it only seeds listen.json's "*".
  env.OV_SUPERAGENT_GROUP_ADDRESSED_ONLY = agent.groupAddressedOnly ? 'true' : 'false';
  env.OV_SUPERAGENT_SCHEDULER = agent.scheduler;
  env.OV_SUPERAGENT_WORKER_PROFILES_JSON = JSON.stringify(agent.workerProfiles);
  env.OV_SUPERAGENT_TASK_WORKER_CHOICE = agent.taskWorkerChoice ? 'true' : 'false';
  env.OV_SUPERAGENT_TASK_PROGRESS_ENABLED = agent.taskProgress ? 'true' : 'false';
  env.OV_SUPERAGENT_MEETING_NOTES = agent.meetingNotes ? 'true' : 'false';
  // Set or removed, so another instance's consent never leaks in.
  if (agent.privacyConsent) env.OV_SUPERAGENT_PRIVACY_CONSENT_JSON = JSON.stringify(agent.privacyConsent.capabilities);
  else delete env.OV_SUPERAGENT_PRIVACY_CONSENT_JSON;
  if (agent.dshVersion) {
    env.DSH_BIN = managedDshBin(agent.dshVersion, env);
    env.OV_SUPERAGENT_DSH_VERSION = agent.dshVersion;
  } else delete env.OV_SUPERAGENT_DSH_VERSION;
  // Set or removed, so another instance's judge never leaks in. The key itself
  // comes from the process environment (applyDeploymentDaemonEnv).
  if (agent.listenJudge) env.OV_SUPERAGENT_LISTEN_JUDGE_JSON = JSON.stringify(agent.listenJudge);
  else delete env.OV_SUPERAGENT_LISTEN_JUDGE_JSON;
  env.OV_SUPERAGENT_DSH_HOME_MODE = agent.dshHomeMode;
  env.OV_SUPERAGENT_DWS_AUTH_MODE = agent.dwsAuthMode;
  env.OV_SUPERAGENT_DSH_SKILL_ROOTS = JSON.stringify(agent.dshSkillRoots);
  if (agent.soulUri) env.OV_SUPERAGENT_SOUL_URI = agent.soulUri;
  else delete env.OV_SUPERAGENT_SOUL_URI;
  delete env.OV_SUPERAGENT_ROLE;
  env.OV_SUPERAGENT_CHANNEL = agent.channel;
  env.OV_SUPERAGENT_CONNECTORS_JSON = JSON.stringify(agent.connectors);
  if (agent.externalConnectors.length > 0) {
    env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON = JSON.stringify(agent.externalConnectors);
  } else delete env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON;
  if (agent.emailAccounts.length > 0) env.OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON = JSON.stringify(agent.emailAccounts);
  else delete env.OV_SUPERAGENT_EMAIL_ACCOUNTS_JSON;
  return agent;
}

function consoleTargetsFor(deployment) {
  return Object.fromEntries(deployment.agents.map((agent) => [
    agent.id,
    {
      app: `superagent-${agent.id}`,
      readyUrl: `http://127.0.0.1:${agent.port}/ready`,
    },
  ]));
}

module.exports = {
  AGENT_FIELDS,
  BUILTIN_CHANNELS,
  BUILTIN_CONNECTORS,
  INSTANCE_ID,
  LISTEN_JUDGE_APIS,
  LISTEN_JUDGE_KEY_ENV,
  PRIVACY_CAPABILITIES,
  PRIVACY_CONSENT_VERSION,
  RESERVED_INSTANCE_IDS,
  ROLE_PRESETS,
  SCHEDULERS,
  CONTROL_ENV_MAX_BYTES,
  DAEMON_ENV_FIELDS,
  DAEMON_PROXY_ENV_FIELDS,
  DAEMON_SECRET_ENV_FIELDS,
  DAEMON_SHELL_ENV_FIELDS,
  DEPLOYMENT_MANIFEST_MAX_BYTES,
  RETIRED_MODEL_RUNTIME_ALIASES,
  RETIRED_RUNTIME_MODEL_ENV,
  TOP_LEVEL_FIELDS,
  applyDeploymentAgentEnv,
  applyDeploymentDaemonEnv,
  deploymentDaemonEnvOverrides,
  loadDeploymentManifest,
  listenJudgeUrlProblem,
  loadSecretsFile,
  openVikingAgentEnv,
  proxyEnv,
  resolveDeploymentManifestPath,
  resolveSecretsFilePath,
  resolvedDeploymentDaemonEnv,
  selectDeploymentAgent,
  consoleTargetsFor,
};
