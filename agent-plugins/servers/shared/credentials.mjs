// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

import { expandHome, ovHome, userOvDir } from "./home.mjs";

const DEFAULT_OVCLI_CONF_PATH = join(userOvDir(), "ovcli.conf");
const DEFAULT_OV_CONF_PATH = join(userOvDir(), "ov.conf");
const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 1000;

function str(val, fallback = "") {
  if (typeof val === "string" && val.trim()) return val.trim();
  return fallback;
}

function normalizePath(value) {
  const raw = str(value, "");
  if (!raw) return "";
  // `~`, `~/x`, and on Windows `~\x` too.
  return resolvePath(expandHome(raw));
}

function tryLoadJson(path) {
  if (!path) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Build the User-Agent every harness plugin sends on OpenViking-bound requests.
 * Shape is `name/semver` so downstream stats layers can parse it as one token.
 */
export function buildUserAgent(harness, version) {
  return `openviking-memory-${harness}/${str(version, "") || "0.0.0"}`;
}

/**
 * Read a plugin manifest's `version` field. Accepts a path or a URL (so callers
 * can resolve relative to import.meta.url). Returns "" when unreadable so the
 * User-Agent falls back to 0.0.0 instead of throwing inside a short-lived hook.
 */
export function readManifestVersion(manifest) {
  try {
    return str(JSON.parse(readFileSync(manifest, "utf-8")).version, "");
  } catch {
    return "";
  }
}

function looksLikeOvcli(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.server && typeof obj.server === "object") return false;
  return Boolean(
    typeof obj.url === "string" ||
    typeof obj.api_key === "string" ||
    typeof obj.account === "string" ||
    typeof obj.account_id === "string" ||
    typeof obj.user === "string" ||
    typeof obj.user_id === "string" ||
    typeof obj.actor_peer_id === "string" ||
    Object.hasOwn(obj, "connections"),
  );
}

function hasCredentialFields(obj) {
  if (!obj || typeof obj !== "object") return false;
  return [
    "url",
    "api_key",
    "account",
    "account_id",
    "user",
    "user_id",
    "actor_peer_id",
    "peer_id",
  ].some((key) => typeof obj[key] === "string");
}

export function loadCredentialFiles(env = process.env) {
  const cliPathCandidate = normalizePath(env.OPENVIKING_CLI_CONFIG_FILE) || DEFAULT_OVCLI_CONF_PATH;
  const ovPathCandidate = normalizePath(env.OPENVIKING_CONFIG_FILE) || DEFAULT_OV_CONF_PATH;
  const cliPathEnv = Boolean(str(env.OPENVIKING_CLI_CONFIG_FILE, ""));
  const ovPathEnv = Boolean(str(env.OPENVIKING_CONFIG_FILE, ""));

  let cliFile = tryLoadJson(cliPathCandidate);
  let cliPath = cliFile ? cliPathCandidate : "";
  let ovFile = tryLoadJson(ovPathCandidate);
  let ovPath = ovFile ? ovPathCandidate : "";

  // Backward compat: older plugin installs used OPENVIKING_CONFIG_FILE for
  // both ov.conf and ovcli.conf. Preserve that when the file is ovcli-shaped.
  if (ovPathEnv && !cliPathEnv && looksLikeOvcli(ovFile)) {
    cliFile = ovFile;
    cliPath = ovPath;
    ovFile = null;
    ovPath = "";
  }

  return {
    cliFile: cliFile || {},
    cliPath,
    cliPathCandidate,
    ovFile: ovFile || {},
    ovPath,
  };
}

/**
 * The environment variables that name part of the connection. Any one of them
 * set is what takes the chain off ovcli.conf in `auto` mode, so a variable
 * that only tunes how the chain runs must not be on this list: an
 * `OPENVIKING_AUTH_MODE` exported on its own would otherwise unpin the file.
 */
export const CREDENTIAL_ENV_VARS = [
  "OPENVIKING_URL",
  "OPENVIKING_BASE_URL",
  "OPENVIKING_MCP_URL",
  "OPENVIKING_BEARER_TOKEN",
  "OPENVIKING_API_KEY",
  "OPENVIKING_ACCOUNT",
  "OPENVIKING_USER",
  "OPENVIKING_PEER_ID",
];

/** Every environment variable `resolveConnection` reads. */
export const CONNECTION_ENV_VARS = [
  ...CREDENTIAL_ENV_VARS,
  "OPENVIKING_AUTH_MODE",
  "OPENVIKING_CREDENTIAL_SOURCE",
  "OPENVIKING_CREDENTIALS_SOURCE",
  "OPENVIKING_CLI_CONFIG_FILE",
  "OPENVIKING_CONFIG_FILE",
];

function isSection(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * ov.conf spells its sections snake_case while a host may call itself
 * `claude-code` or `trae-cn`, so both spellings land on the same block. The
 * normalization stays inline rather than importing `config-schema.mjs`, which
 * the portable agent-plugins bundle would then have to ship as well.
 */
function sectionKey(harness) {
  return String(harness || "").trim().toLowerCase().replace(/-/g, "_");
}

/** The calling harness's own section of ov.conf. */
function harnessSection(ovFile, harness) {
  const section = ovFile[sectionKey(harness)];
  return isSection(section) ? section : {};
}

/**
 * ovcli.conf's `plugin` section as this harness sees it: the shared scalars,
 * then `plugin.<harness>` over them in both spellings, the hyphenated one last.
 * `loadPluginSettings` merges the same way for every other knob, and the two
 * must agree or a key would win in the hooks and lose here.
 */
function pluginSection(cliFile, harness) {
  const plugin = isSection(cliFile.plugin) ? cliFile.plugin : {};
  const merged = {};
  for (const [key, value] of Object.entries(plugin)) {
    if (!isSection(value)) merged[key] = value;
  }
  const key = sectionKey(harness);
  for (const candidate of [key, key.replace(/_/g, "-")]) {
    if (candidate && isSection(plugin[candidate])) Object.assign(merged, plugin[candidate]);
  }
  return merged;
}

/** A knob-file scalar as the schema coerces a string knob: `12345` is "12345". */
function scalar(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

const AUTH_MODES = ["trusted", "api_key"];

function normalizeAuthMode(value) {
  const mode = str(value, "").toLowerCase();
  return AUTH_MODES.includes(mode) ? mode : "";
}

function authModeIn(section) {
  return normalizeAuthMode(section.authMode) || normalizeAuthMode(section.auth_mode);
}

function sourceMode(env) {
  const raw = str(env.OPENVIKING_CREDENTIAL_SOURCE, str(env.OPENVIKING_CREDENTIALS_SOURCE, "auto"))
    .toLowerCase();
  if (raw === "env" || raw === "environment") return "env";
  if (raw === "cli" || raw === "ovcli" || raw === "file" || raw === "config") return "cli";
  return "auto";
}

function hasEnvCredentialFields(env) {
  return CREDENTIAL_ENV_VARS.some((name) => str(env[name], ""));
}

function trimSlash(value) {
  return value.replace(/\/+$/, "");
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function directoryKey(path) {
  const normalized = resolvePath(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function pathConnections(value, env) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("ovcli.conf connections must be an array");
  const seen = new Set();
  return value.map((entry) => {
    if (!isSection(entry)) throw new Error("ovcli.conf connections[] must be an object");
    const directory = expandHome(str(entry.path), env);
    if (!isAbsolute(directory)) {
      throw new Error("ovcli.conf connections[].path must be an absolute or ~-prefixed directory");
    }
    const path = directoryKey(directory);
    if (seen.has(path)) throw new Error("ovcli.conf connections[].path must be unique");
    seen.add(path);
    const fields = {};
    for (const key of ["url", "api_key", "account", "user"]) {
      if (entry[key] === undefined) continue;
      if (typeof entry[key] !== "string") {
        throw new Error(`ovcli.conf connections[].${key} must be a string`);
      }
      fields[key] = entry[key];
    }
    return { path, fields };
  });
}

function matchConnection(entries, cwd) {
  if (!cwd) return null;
  const directory = directoryKey(cwd);
  let match = null;
  for (const entry of entries) {
    const suffix = relative(entry.path, directory);
    if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) continue;
    if (!match || entry.path.length > match.path.length) match = entry;
  }
  return match;
}

function readSessionConnection(file, { legacy = false } = {}) {
  if (!file) return null;
  let saved;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error("Cannot read the session's saved OpenViking connection");
  }
  if (saved?.version !== 1 || typeof saved.path !== "string" || typeof saved.route !== "string"
      || (!legacy && (typeof saved.cwd !== "string" || typeof saved.cliPath !== "string"))) {
    throw new Error("Invalid saved OpenViking connection");
  }
  return saved;
}

function saveSessionConnection(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    // Publish a complete record without replacing a concurrent event's choice.
    linkSync(temp, file);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** The first layer that holds a value, with the source label and file it names. */
function firstLayer(layers) {
  for (const [value, source, path = ""] of layers) {
    if (value) return { value, source, path };
  }
  return { value: "", source: "none", path: "" };
}

/**
 * The one connection a harness has: which server, which key, whose identity,
 * and whether that identity goes on the wire. Hooks reach it through
 * `buildPluginConfig`, every MCP proxy through the same loader or through
 * `buildProxyConnection`, so the two sides of one harness cannot disagree.
 *
 * Only three sources supply credentials: an embedding host, the environment,
 * and the machine-local files. The working directory selects an optional
 * ovcli.conf connection. A native session keeps its original selection.
 *
 * ovcli.conf pins the chain when it names a url, key, identity or peer and the
 * environment names none of those; pinned, the environment's credentials no
 * longer apply. `OPENVIKING_CREDENTIAL_SOURCE` forces either side, and forced
 * to `env` no file is read at all — which is what lets a parent process hand a
 * resolved connection, including an empty key, to a child verbatim. Every chain
 * runs host → env (unpinned) → ovcli.conf → its `plugin.<harness>` and
 * `plugin` keys → ov.conf's harness section; the key then ends at
 * `server.root_api_key`, which a pinned chain reaches only with
 * `rootKeyFallback`, and the identity skips ov.conf's harness section when
 * pinned. The auth mode reads the environment in either mode, then the
 * `plugin` keys, the harness section and `server.auth_mode`; failing all of
 * them, an identity from any layer means the deployment expects one.
 */
export function resolveConnection(harness, {
  cwd = null,
  sessionId = "",
  bindSession = true,
  env = process.env,
  files = null,
  hostInput = {},
  rootKeyFallback = false,
} = {}) {
  const name = str(harness, "");
  const loaded = files || loadCredentialFiles(env);
  const { cliFile: originalCliFile, ovFile, cliPath, ovPath } = loaded;
  const host = hostInput || {};
  const mode = sourceMode(env);
  const entries = mode === "env" ? [] : pathConnections(originalCliFile.connections, env);
  const pathScoped = entries.length > 0 || (mode === "env" && Array.isArray(originalCliFile.connections)
    && originalCliFile.connections.length > 0);
  const stateDir = join(ovHome(env), "connection-state");
  const stateFile = sessionId ? join(stateDir, `${digest([sectionKey(name), sessionId])}.json`) : "";
  const saved = readSessionConnection(stateFile);
  const prior = !saved && sessionId && cliPath ? readSessionConnection(
    join(stateDir, `${digest([sectionKey(name), cliPath, sessionId])}.json`), { legacy: true },
  ) : null;
  const binding = saved || prior;
  const matching = matchConnection(entries, cwd);
  const selected = binding ? entries.find((entry) => entry.path === binding.path) : matching;
  if ((saved && saved.cliPath !== cliPath) || (binding?.path && !selected)) {
    throw new Error("The session's OpenViking connection was removed; start a new session");
  }
  const cliFile = selected ? { ...originalCliFile, ...selected.fields } : originalCliFile;
  const envHasCredentials = hasEnvCredentialFields(env);
  const pinned = mode === "cli" ||
    (mode === "auto" && !envHasCredentials && Boolean(cliPath) && hasCredentialFields(cliFile));
  const unpinned = (layer) => (pinned ? [] : [layer]);
  const fromFiles = mode !== "env";
  const filed = (...layers) => (fromFiles ? layers : []);
  const plugin = pluginSection(cliFile, name);
  const section = harnessSection(ovFile, name);
  const server = isSection(ovFile.server) ? ovFile.server : {};

  const key = firstLayer([
    [str(host.apiKey, ""), "host"],
    ...unpinned([str(env.OPENVIKING_BEARER_TOKEN, str(env.OPENVIKING_API_KEY, "")), "env"]),
    ...filed(
      [str(cliFile.api_key, ""), "ovcli", cliPath],
      [scalar(plugin.apiKey), "ovcli", cliPath],
      [scalar(section.apiKey), "ov", ovPath],
    ),
    ...((pinned && !rootKeyFallback) ? [] : filed([str(server.root_api_key, ""), "ov", ovPath])),
  ]);

  const identity = (hostValue, envName, cliValue, knob) => firstLayer([
    [str(hostValue, ""), "host"],
    ...unpinned([str(env[envName], ""), "env"]),
    ...filed([cliValue, "ovcli", cliPath], [scalar(plugin[knob]), "ovcli", cliPath]),
    ...(pinned ? [] : filed([str(section[knob], ""), "ov", ovPath])),
  ]).value;
  const account = identity(host.account, "OPENVIKING_ACCOUNT", str(cliFile.account, str(cliFile.account_id, "")), "accountId");
  const user = identity(host.user, "OPENVIKING_USER", str(cliFile.user, str(cliFile.user_id, "")), "userId");

  const peerId = firstLayer([
    ...unpinned([str(env.OPENVIKING_PEER_ID, ""), "env"]),
    ...filed([str(cliFile.actor_peer_id, str(cliFile.peer_id, "")), "ovcli"]),
    ...(pinned ? [] : filed([str(section.peerId, str(section.peer_id, "")), "ov"])),
  ]).value;

  const authMode = normalizeAuthMode(host.authMode)
    || normalizeAuthMode(env.OPENVIKING_AUTH_MODE)
    || (fromFiles && (authModeIn(plugin) || authModeIn(section) || normalizeAuthMode(server.auth_mode)))
    || ((account || user) ? "trusted" : "api_key");

  const hostBaseUrl = trimSlash(str(host.baseUrl, ""));
  const envUrl = pinned ? "" : str(env.OPENVIKING_URL, str(env.OPENVIKING_BASE_URL, ""));
  const fileUrl = fromFiles ? (str(cliFile.url, "") || str(server.url, "")) : "";
  const baseUrl = hostBaseUrl || trimSlash(envUrl || fileUrl) || serverAddress(fromFiles ? server : {});
  const envMcpUrl = pinned ? "" : str(env.OPENVIKING_MCP_URL, "");
  const mcpUrl = (!hostBaseUrl && envMcpUrl) ? envMcpUrl : `${baseUrl}/mcp`;
  const route = [baseUrl, mcpUrl, account, user, authMode];
  // Without identity headers, the key itself can select the tenant.
  const routeId = digest(authMode === "api_key" ? [...route, key.value] : route);
  const priorRoute = prior && digest([
    trimSlash(str(cliFile.url)), str(cliFile.account, str(cliFile.account_id)),
    str(cliFile.user, str(cliFile.user_id)),
  ]);
  const verifiedPrior = prior && prior.route === priorRoute && authMode === "trusted"
    && baseUrl === trimSlash(str(cliFile.url)) && mcpUrl === `${baseUrl}/mcp`
    && account === str(cliFile.account, str(cliFile.account_id)) && user === str(cliFile.user, str(cliFile.user_id));
  if ((saved && saved.route !== routeId) || (prior && !verifiedPrior)) {
    throw new Error("The session's OpenViking server or identity changed; start a new session");
  }
  const scoped = pathScoped || Boolean(binding);
  const connectionCwd = saved ? saved.cwd : (
    prior && matching?.path !== selected?.path ? selected?.path || "" : (scoped && cwd ? resolvePath(cwd) : "")
  );
  if (bindSession && stateFile && !saved && scoped && !saveSessionConnection(stateFile, {
    version: 1, cliPath, path: selected?.path || "", cwd: connectionCwd, route: routeId,
  })) {
    return resolveConnection(harness, { cwd, sessionId, env, files: loaded, hostInput, rootKeyFallback });
  }

  return {
    ...loaded,
    harness: name,
    credentialSource: pinned ? "ovcli" : ((mode === "env" || envHasCredentials) ? "env" : "auto"),
    baseUrl,
    mcpUrl,
    apiKey: key.value,
    account,
    user,
    peerId,
    authMode,
    sendIdentityHeaders: authMode === "trusted",
    hasApiKey: Boolean(key.value),
    // Which layer supplied the key and the file behind it, empty when the key
    // came from the host or the environment. A doctor and a 401 hint report it;
    // `credentialSource` is the mode the chain ran in, not a file.
    apiKeySource: key.source,
    credentialPath: key.path,
    connectionPath: selected?.path || "",
    connectionFields: selected ? Object.keys(selected.fields) : [],
    connectionCwd,
    connectionScope: scoped ? digest([...route, key.value]) : "",
    connectionStateScope: scoped ? routeId : "",
    sessionBound: Boolean(binding),
  };
}

function serverAddress(server) {
  const host = str(server.host, "127.0.0.1").replace("0.0.0.0", "127.0.0.1");
  const port = Number.isFinite(Number(server.port)) ? Math.floor(Number(server.port)) : 1933;
  return `http://${host}:${port}`;
}

function envFlag(env, name) {
  const raw = str(env[name], "").toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function clampTimeout(value) {
  const raw = str(value, "");
  const parsed = raw ? Number(raw) : NaN;
  return Math.max(MIN_TIMEOUT_MS, Math.floor(Number.isFinite(parsed) ? parsed : DEFAULT_TIMEOUT_MS));
}

/**
 * Everything a stdio MCP proxy needs, for a package that ships no hooks.
 *
 * `buildPluginConfig` answers the same question one layer up, but reaching it
 * means vendoring the knob schema and the workspace layers — a closure the
 * portable agent-plugins bundle would carry in git to send one HTTP header.
 * This is the same connection plus what a proxy adds to it: the User-Agent,
 * the request timeout, and the debug log.
 *
 * The api_key ends at `server.root_api_key` even when ovcli.conf pinned the
 * chain to itself. A portable package has no installer to migrate anyone, so
 * an install that names only a `url` there keeps the key it has always used.
 */
export function buildProxyConnection(harness, { cwd = process.cwd(), env = process.env, manifestUrl = "", version = "" } = {}) {
  const name = str(harness);
  const connection = resolveConnection(name, { cwd, env, rootKeyFallback: true });
  return {
    harness: name,
    userAgent: buildUserAgent(name, str(version) || (manifestUrl ? readManifestVersion(manifestUrl) : "")),
    baseUrl: connection.baseUrl,
    mcpUrl: connection.mcpUrl,
    apiKey: connection.apiKey,
    account: connection.account,
    user: connection.user,
    peerId: connection.peerId,
    authMode: connection.authMode,
    sendIdentityHeaders: connection.sendIdentityHeaders,
    credentialSource: connection.credentialSource,
    apiKeySource: connection.apiKeySource,
    credentialPath: connection.credentialPath,
    connectionScope: connection.connectionScope,
    hasApiKey: connection.hasApiKey,
    cliPath: connection.cliPath,
    ovPath: connection.ovPath,
    timeoutMs: clampTimeout(env.OPENVIKING_TIMEOUT_MS),
    debug: envFlag(env, "OPENVIKING_DEBUG"),
    debugLogPath: str(env.OPENVIKING_DEBUG_LOG)
      || join(userOvDir(), "logs", `${name}.log`),
  };
}
