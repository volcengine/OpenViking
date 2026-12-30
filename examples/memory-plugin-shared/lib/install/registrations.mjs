/**
 * Every hook, MCP server and status line the installer registers, rendered as data for one target OS; the
 * writers only merge it into the user's files. POSIX output is what the installer has always written; win32
 * writes the form each host runs without Git Bash. Nothing here reads process.platform: the target OS is the
 * `os` argument.
 */

import fs from "node:fs";
import path from "node:path";

import { managedServiceAt } from "../../../agent-hook-plugin/lib/managed-services.mjs";
import { updateOpencodeConfig } from "./jsonc-edit.mjs";

const INTEGRATION_ID = "openviking-memory";
const DEFAULT_PLUGIN_ID = "openviking-memory@openviking";

const ROOT_PLACEHOLDER = "__OPENVIKING_PLUGIN_ROOT__";
const CLIENT_PLACEHOLDER = "__OPENVIKING_CLIENT_ID__";

// Hosts whose static manifest names its own root through a variable the host substitutes and exports.
const ROOT_VARS = {
  claude: "CLAUDE_PLUGIN_ROOT",
  codex: "PLUGIN_ROOT",
  qoder: "QODER_PLUGIN_ROOT",
  codebuddy: "CODEBUDDY_PLUGIN_ROOT",
};

export class UnsafePathError extends Error {
  constructor(file, reason) {
    super(`${file} ${reason}`);
    this.code = "OV_UNSAFE_PATH";
    this.path = file;
  }
}

const isWindows = (os) => os === "win32";
const pathFor = (os) => (isWindows(os) ? path.win32 : path.posix);

export function configPath(os, file) {
  return isWindows(os) ? String(file).replaceAll("\\", "/") : file;
}

function shellArg(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

// PowerShell treats typographic single quotes as quotes too, so they are doubled as well.
const PS_SINGLE_QUOTES = /['\u2018\u2019\u201A\u201B]/gu;
// Characters that end or expand inside a PowerShell (or sh) double-quoted string.
const DOUBLE_QUOTE_UNSAFE = /["`$\u201C\u201D\u201E]/u;

export function isDoubleQuoteSafe(text) {
  return !DOUBLE_QUOTE_UNSAFE.test(String(text));
}

export function powershellArg(value) {
  return `'${String(value).replace(PS_SINGLE_QUOTES, "$&$&")}'`;
}

function integrationEnv(version, clientId) {
  return {
    OPENVIKING_INTEGRATION_ID: INTEGRATION_ID,
    OPENVIKING_INTEGRATION_VERSION: version,
    OPENVIKING_HOOK_SOURCE: clientId,
  };
}

function readTemplate(templateRoot, ...parts) {
  const file = path.join(templateRoot, ...parts);
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/u, "");
  return JSON.parse(raw);
}

function insideHome(os, home, file) {
  if (!home) return null;
  const p = pathFor(os);
  const rel = p.relative(home, file);
  if (!rel || rel.startsWith("..") || p.isAbsolute(rel)) return null;
  return rel;
}

function parseHookTemplate(command, clientId) {
  const match = /^node\s+"?__OPENVIKING_PLUGIN_ROOT__\/([^\s"]+)"?(\s.*)?$/u.exec(command);
  if (!match) throw new Error(`Unsupported ${clientId} hook command template: ${command}`);
  const argsText = (match[2] || "").replaceAll(CLIENT_PLACEHOLDER, clientId);
  return { script: match[1], argsText, args: argsText.trim() ? argsText.trim().split(/\s+/u) : [] };
}

/**
 * win32 hook forms: Cursor and TRAE run `command` in PowerShell and have no other field; Copilot's exec form and
 * ZCode's `process` runner spawn argv without a shell; MiniMax Code runs `command` through cmd.exe.
 */
const WIN32_HOOK_STYLE = { cursor: "powershell", trae: "powershell", copilot: "exec", zcode: "process", mcode: "cmd" };

// Cursor fails open on a timeout, and PowerShell plus a cold Node start can exceed its 5-second budget on
// Windows; every budget below 15 s is raised.
const CURSOR_WIN32_MIN_TIMEOUT = 15;

/** POSIX: `<env prefix> '<node>' '<root>/<script>' <args> # openviking-memory`. */
function renderJsonHookHandler(handler, ctx) {
  const { kind, clientId, root, nodeBin, version, os, home } = ctx;
  if (typeof handler.command !== "string") return handler;
  const { script, argsText, args } = parseHookTemplate(handler.command, clientId);
  if (!isWindows(os)) {
    const envPrefix = Object.entries(integrationEnv(version, clientId))
      .map(([key, value]) => `${key}=${shellArg(value)}`)
      .join(" ");
    return { ...handler, command: `${envPrefix} ${shellArg(nodeBin)} ${shellArg(path.posix.join(root, script))}${argsText} # openviking-memory` };
  }
  const scriptPath = path.win32.join(root, script);
  const style = WIN32_HOOK_STYLE[kind];
  if (style === "exec") {
    return replaceKey(handler, "command", {
      exec: configPath(os, nodeBin),
      args: [configPath(os, scriptPath), ...args],
      env: integrationEnv(version, clientId),
    });
  }
  if (style === "process") {
    // The process runner has no `timeout` (seconds) and no `env`: timeoutMs only.
    const { type: _type, command: _command, timeout, ...rest } = handler;
    return {
      type: "process",
      command: configPath(os, nodeBin),
      args: [configPath(os, scriptPath), ...args],
      ...(timeout === undefined ? {} : { timeoutMs: Number(timeout) * 1000 }),
      ...rest,
    };
  }
  if (style === "cmd") {
    return { ...handler, command: [cmdPath(nodeBin, home), cmdPath(scriptPath, home), ...args].join(" ") };
  }
  if (style === "powershell") {
    const next = { ...handler, command: powershellCommand({ nodeBin, scriptPath, args, home }) };
    if (kind === "cursor" && Number(next.timeout) < CURSOR_WIN32_MIN_TIMEOUT) next.timeout = CURSOR_WIN32_MIN_TIMEOUT;
    return next;
  }
  throw new Error(`No Windows hook form for ${kind}`);
}

function replaceKey(value, key, replacement) {
  const out = {};
  for (const [name, child] of Object.entries(value)) {
    if (name === key) Object.assign(out, replacement);
    else out[name] = child;
  }
  return out;
}

/**
 * No env prefix and no trailing `# ...`: Cursor pastes the command inside `& { $input | <command> }`, so a
 * comment would swallow the closing brace. A profile path is named through `$env:USERPROFILE`, so a user name
 * with a space, apostrophe or CJK never appears. Node is always pinned: a node.exe under the profile is often on
 * PATH only in the shell that ran the installer, not in the one the GUI host starts.
 */
export function powershellCommand({ nodeBin, scriptPath, args = [], home }) {
  return ["&", powershellPath(nodeBin, home), powershellPath(scriptPath, home), ...args].join(" ");
}

/** `"$env:USERPROFILE/<rel>"` for a path under the profile, else a single-quoted literal; forward slashes. */
function powershellPath(file, home) {
  const rel = insideHome("win32", home, file);
  return rel !== null && isDoubleQuoteSafe(rel)
    ? `"$env:USERPROFILE/${configPath("win32", rel)}"`
    : powershellArg(configPath("win32", file));
}

// What cmd.exe still acts on inside double quotes: % and (under delayed expansion) ! expand, " ends the quotes.
const CMD_QUOTE_UNSAFE = /["%!]/u;

/**
 * `"%USERPROFILE%/<rel>"` for a path under the profile, else the double-quoted path; forward slashes. The command
 * runs as cmd.exe /d /s /c "<command>": /s strips only the outer quotes, & | < > ^ ( ) and spaces stay literal
 * inside each quoted path, and %USERPROFILE% expands once, so a user name never needs escaping.
 */
function cmdPath(file, home) {
  const rel = insideHome("win32", home, file);
  if (CMD_QUOTE_UNSAFE.test(rel ?? file)) {
    throw new UnsafePathError(file, "contains a character that cmd.exe would expand inside double quotes");
  }
  return `"${rel === null ? configPath("win32", file) : `%USERPROFILE%/${configPath("win32", rel)}`}"`;
}

export function renderJsonHooks({ kind, clientId, root, nodeBin, version, os = "linux", home, template }) {
  if (!template?.hooks || typeof template.hooks !== "object" || Array.isArray(template.hooks)) {
    throw new Error(`Invalid ${clientId} hooks template`);
  }
  const ctx = { kind, clientId, root, nodeBin, version, os, home };
  const renderValue = (value) => {
    if (Array.isArray(value)) return value.map(renderValue);
    if (!value || typeof value !== "object") return value;
    if (typeof value.command === "string" && !Array.isArray(value.hooks)) return renderJsonHookHandler(value, ctx);
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, renderValue(child)]));
  };
  const hooks = {};
  for (const [event, entries] of Object.entries(template.hooks)) {
    if (!Array.isArray(entries)) throw new Error(`Invalid ${clientId} hook entries for ${event}`);
    hooks[event] = renderValue(entries);
  }
  return hooks;
}

export function renderJsonMcpServer({ clientId, root, nodeBin, version, os = "linux", templateServer }) {
  if (!templateServer || typeof templateServer !== "object" || Array.isArray(templateServer)) {
    throw new Error(`Invalid ${clientId} MCP template`);
  }
  const proxy = pathFor(os).join(root, "servers", "mcp-proxy.mjs");
  return {
    ...templateServer,
    command: configPath(os, nodeBin),
    args: [configPath(os, proxy)],
    env: { ...(templateServer.env || {}), ...integrationEnv(version, clientId) },
  };
}

const STATUSLINE_SCRIPT = 'const fs=require("fs"),os=require("os"),path=require("path"),url=require("url");try{const d=process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),".claude");const e=JSON.parse(fs.readFileSync(path.join(d,"plugins","installed_plugins.json"),"utf8")).plugins[process.argv[1]]||[];const p=(e.find(x=>x.scope==="user")||e[0]).installPath;import(url.pathToFileURL(path.join(p,"scripts","statusline.mjs")).href).catch(()=>{})}catch{}';

export const STATUSLINE_LAUNCHER = "statusline-launch.mjs";

export function statuslineLauncherPath({ os = "win32", ovHome }) {
  return pathFor(os).join(ovHome, "agent-integrations", "claude-code", STATUSLINE_LAUNCHER);
}

export function claudeStatuslineLauncher(pluginId = DEFAULT_PLUGIN_ID) {
  return [
    "// Written by the OpenViking installer: Claude Code runs this file as its status line.",
    "// It finds the installed plugin each time, so the status line follows plugin updates.",
    'import fs from "node:fs";',
    'import os from "node:os";',
    'import path from "node:path";',
    'import { pathToFileURL } from "node:url";',
    "",
    `const pluginId = ${JSON.stringify(pluginId)};`,
    "try {",
    '  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");',
    '  const entries = JSON.parse(fs.readFileSync(path.join(dir, "plugins", "installed_plugins.json"), "utf8")).plugins[pluginId] || [];',
    '  const root = (entries.find((entry) => entry.scope === "user") || entries[0]).installPath;',
    '  await import(pathToFileURL(path.join(root, "scripts", "statusline.mjs")).href).catch(() => {});',
    "} catch {}",
    "",
  ].join("\n");
}

/**
 * Windows PowerShell 5.1 strips the double quotes inside the POSIX `node -e '<script>'`, so on win32 the lookup
 * lives in a file. Claude runs the status line in Git Bash or PowerShell, so the path is double-quoted with
 * forward slashes, valid in both; a path that would expand inside double quotes is refused.
 */
export function renderClaudeStatusline({ os = "linux", ovHome, pluginId = DEFAULT_PLUGIN_ID }) {
  if (!isWindows(os)) {
    return { command: `node -e '${STATUSLINE_SCRIPT}' '${pluginId}'`, launcher: null };
  }
  const file = statuslineLauncherPath({ os, ovHome });
  const written = configPath(os, file);
  if (DOUBLE_QUOTE_UNSAFE.test(written)) {
    throw new UnsafePathError(written, "contains a character that a double-quoted status line command would expand");
  }
  const content = claudeStatuslineLauncher(pluginId);
  return { command: `node "${written}"`, launcher: { path: file, content } };
}

const MARKETPLACE_HOOK = {
  codebuddy: /^node\s+"?\$\{CODEBUDDY_PLUGIN_ROOT\}\/([^\s"]+)"?(\s.*)?$/u,
  qoder: /^node\s+"?\$\{QODER_PLUGIN_ROOT\}\/([^\s"]+)"?(\s.*)?$/u,
};

export function renderMarketplaceManifest({ label, version }) {
  return {
    name: "openviking",
    description: `OpenViking plugins for ${label} (managed by the OpenViking installer).`,
    owner: { name: "OpenViking" },
    plugins: [{
      name: INTEGRATION_ID,
      description: `Persistent context for ${label}, powered by OpenViking.`,
      version,
      source: "./openviking-memory",
      category: "productivity",
    }],
  };
}

function mapHandlers(hooks, fn) {
  return Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, groups.map((group) => (
    Array.isArray(group.hooks) ? { ...fn.group(group), hooks: group.hooks.map((handler) => fn.handler(handler)) } : fn.handler(group)
  ))]));
}

/**
 * POSIX: the template, verbatim.
 * win32 CodeBuddy turns `${CODEBUDDY_PLUGIN_ROOT}` into an MSYS `/c/...` path node.exe cannot open, so the
 * absolute path is written double-quoted with forward slashes, valid in Git Bash and PowerShell.
 * win32 Qoder: the exec form (`args`) needs no Git Bash; `exec: false` keeps the shell form for an older
 * qodercli. Without Git Bash Qoder offers a PowerShell tool in place of Bash, so the URI guard matches it too.
 */
export function renderMarketplaceHooks({ host, os = "linux", template, pluginDir, exec = true }) {
  const hooks = template?.hooks;
  if (!hooks || typeof hooks !== "object") throw new Error(`Invalid ${host} hooks template`);
  if (!isWindows(os)) return template;
  const pattern = MARKETPLACE_HOOK[host];
  if (!pattern) throw new Error(`No marketplace hooks for ${host}`);
  const parse = (command) => {
    const match = pattern.exec(command);
    if (!match) throw new Error(`Unsupported ${host} hook command template: ${command}`);
    return { script: match[1], argsText: match[2] || "", args: (match[2] || "").trim().split(/\s+/u).filter(Boolean) };
  };
  if (host === "codebuddy") {
    const base = configPath(os, pluginDir);
    if (DOUBLE_QUOTE_UNSAFE.test(base)) {
      throw new UnsafePathError(base, "contains a character that a double-quoted CodeBuddy hook command would expand");
    }
    return { ...template, hooks: mapHandlers(hooks, {
      group: (group) => group,
      handler: (handler) => {
        const { script, argsText } = parse(handler.command);
        return { ...handler, command: `node "${base}/${script}"${argsText}` };
      },
    }) };
  }
  return { ...template, hooks: mapHandlers(hooks, {
    group: (group) => (typeof group.matcher === "string" && group.matcher.split("|").includes("Bash")
      && !group.matcher.split("|").includes("PowerShell") ? { ...group, matcher: `${group.matcher}|PowerShell` } : group),
    handler: (handler) => {
      // Already the exec form (a file this renderer wrote): nothing to change.
      if (!exec || Array.isArray(handler.args)) return handler;
      const { script, args } = parse(handler.command);
      return replaceKey(handler, "command", { command: "node", args: [`\${QODER_PLUGIN_ROOT}/${script}`, ...args] });
    },
  }) };
}

/**
 * Antigravity hands the command to cmd.exe with the plugin directory as cwd and has no env field, so this file
 * names the integration the way the POSIX env prefix does, then imports the installed script by file URL. The
 * detached writer re-runs process.argv[1], this file, so it gets the same environment.
 */
export function antigravityLauncher({ target, version }) {
  return [
    "// Written by the OpenViking installer. Antigravity runs hooks through cmd.exe with this",
    "// plugin directory as cwd and no env field, so this file sets what the POSIX command",
    "// passes as an env prefix and hands over to the installed runtime.",
    'import { pathToFileURL } from "node:url";',
    `process.env.OPENVIKING_INTEGRATION_ID = ${JSON.stringify(INTEGRATION_ID)};`,
    `process.env.OPENVIKING_INTEGRATION_VERSION = ${JSON.stringify(String(version))};`,
    'process.env.OPENVIKING_HOOK_SOURCE = "antigravity";',
    `await import(pathToFileURL(${JSON.stringify(target)}).href);`,
    "",
  ].join("\n");
}

/** `withMcp: false`: the user already registered an OpenViking server. `bareNode: false` (win32): name the pinned node. */
export function renderAntigravityPlugin({ os = "linux", root, nodeBin, version, template, withMcp = true, bareNode = true }) {
  const env = integrationEnv(version, "antigravity");
  const launchers = {};
  const render = (command) => {
    const match = /^node\s+__OPENVIKING_PLUGIN_ROOT__\/(\S+)(\s.*)?$/u.exec(command);
    if (!match) throw new Error(`Unsupported Antigravity hook command template: ${command}`);
    const args = (match[2] || "").replaceAll(CLIENT_PLACEHOLDER, "antigravity");
    if (!isWindows(os)) {
      const prefix = Object.entries(env).map(([key, value]) => `${key}=${shellArg(value)}`).join(" ");
      return `${prefix} ${shellArg(nodeBin)} ${shellArg(path.posix.join(root, match[1]))}${args} # openviking-memory`;
    }
    launchers[match[1]] = antigravityLauncher({ target: path.win32.join(root, match[1]), version });
    // A quoted node path reaches cmd.exe intact only from agy 1.5.8 / app 2.33.0 on, so bare `node` is the default.
    const node = bareNode ? "node" : `"${configPath(os, nodeBin)}"`;
    return `${node} ./${match[1]}${args}`;
  };
  const renderHandler = (handler) => (Array.isArray(handler.hooks)
    ? { ...handler, hooks: handler.hooks.map(renderHandler) }
    : { ...handler, command: render(handler.command) });
  const hooks = Object.fromEntries(Object.entries(template).map(([name, events]) => [name,
    Object.fromEntries(Object.entries(events).map(([event, handlers]) => [event, handlers.map(renderHandler)])),
  ]));
  const mcp = withMcp ? {
    mcpServers: {
      openviking: {
        command: configPath(os, nodeBin),
        args: [configPath(os, pathFor(os).join(root, "servers", "mcp-proxy.mjs"))],
        env,
      },
    },
  } : null;
  return { hooks, mcp, launchers };
}

/**
 * How each host runs a string command per OS: POSIX sh; win32 Claude and CodeBuddy PowerShell when Git Bash is
 * absent, Codex, Cursor and TRAE PowerShell, Kimi, Antigravity and MiniMax Code cmd.exe, Qoder's shell form Git
 * Bash.
 */
const STRING_FORMS = {
  claude: { posix: "claude-shell", win32: "claude-shell" },
  codex: { posix: "sh", win32: "powershell" },
  kimicode: { posix: "sh", win32: "cmd" },
  antigravity: { posix: "sh", win32: "cmd" },
  cursor: { posix: "sh", win32: "powershell" },
  trae: { posix: "sh", win32: "powershell" },
  "trae-cn": { posix: "sh", win32: "powershell" },
  codebuddy: { posix: "sh", win32: "powershell" },
  qoder: { posix: "sh", win32: "sh" },
  copilot: { posix: "sh", win32: "sh" },
  mcode: { posix: "sh", win32: "cmd" },
  // ZCode's command runner goes through %ComSpec%; on win32 every hook uses the process form.
  zcode: { posix: "sh", win32: "cmd" },
};

function stringForm(host, os) {
  return STRING_FORMS[host][isWindows(os) ? "win32" : "posix"];
}

function seconds(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n * 1000 : undefined;
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== undefined));
}

function hookRegistrations(hooks, { host, client, os, cwd, rootVar }) {
  const out = [];
  for (const [event, entries] of Object.entries(hooks || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const grouped = Array.isArray(entry.hooks);
      for (const handler of grouped ? entry.hooks : [entry]) {
        const matcher = grouped ? entry.matcher : handler.matcher;
        const base = { host, client, role: "hook", event, ...(matcher === undefined ? {} : { matcher }) };
        if (typeof handler.exec === "string") {
          out.push(compact({ ...base, form: "exec", command: handler.exec, args: handler.args || [], env: handler.env,
            cwd, timeoutMs: seconds(handler.timeoutSec ?? handler.timeout), rootVar }));
        } else if (handler.type === "process") {
          out.push(compact({ ...base, form: "process", command: handler.command, args: handler.args || [], cwd,
            timeoutMs: handler.timeoutMs, rootVar }));
        } else if (Array.isArray(handler.args)) {
          out.push(compact({ ...base, form: "exec", command: handler.command, args: handler.args, cwd,
            timeoutMs: seconds(handler.timeout), rootVar }));
        } else if (typeof handler.command === "string") {
          out.push(compact({ ...base, form: stringForm(host, os), command: handler.command, cwd,
            timeoutMs: seconds(handler.timeout ?? handler.timeoutSec), rootVar }));
        }
      }
    }
  }
  return out;
}

function mcpRegistration(server, { host, client, cwd, rootVar }) {
  if (!server) return [];
  return [compact({ host, client, role: "mcp", event: "", form: "exec", command: server.command,
    args: server.args || [], env: server.env, cwd: server.cwd !== undefined && rootVar ? `\${${rootVar}}/${server.cwd}` : cwd, rootVar })];
}

export function marketplacePluginRegistrations({ host, client = host, os = "linux", hooks, mcp }) {
  const rootVar = ROOT_VARS[host];
  return [
    ...hookRegistrations(hooks?.hooks, { host, client, os, rootVar }),
    ...mcpRegistration(mcp?.mcpServers?.openviking, { host, client, rootVar }),
  ];
}

function defaults(host, { os, home, ovHome, clientId }) {
  const p = pathFor(os);
  const ov = ovHome || p.join(home, ".openviking");
  return {
    ovHome: ov,
    root: p.join(ov, "agent-integrations", clientId),
    marketplacePluginDir: p.join(ov, "agent-integrations", host, "marketplace", INTEGRATION_ID),
    antigravityPluginDir: p.join(home, ".gemini", "config", "plugins", INTEGRATION_ID),
    kimiPluginDir: p.join(home, ".kimi-code", "plugins", "managed", INTEGRATION_ID),
    opencodeDir: p.join(home, ".config", "opencode"),
  };
}

const CONFIG_KIND = { cursor: "cursor", trae: "trae", "trae-cn": "trae", zcode: "zcode", copilot: "copilot", mcode: "mcode" };
const MARKETPLACE_LABEL = { codebuddy: "CodeBuddy Code", qoder: "Qoder CLI" };

/**
 * Everything one host gets on one OS: `files` (what the installer writes into an empty config) and
 * `registrations`. `templateRoot` defaults to `root`: the engine ships without agent-hook-plugin, so the
 * templates come from the installed integration.
 */
export function renderHost(options) {
  const { os = "linux", home, nodeBin, version } = options;
  // A caller names a host by `kind` + `clientId`; the catalog by `host`.
  const host = options.host || (options.clientId === "claude-code" ? "claude" : options.clientId) || options.kind;
  const clientId = host === "claude" ? "claude-code" : host;
  const d = defaults(host, { os, home, ovHome: options.ovHome, clientId });
  const root = options.root || d.root;
  const templateRoot = options.templateRoot || root;
  const p = pathFor(os);

  if (CONFIG_KIND[host]) {
    const kind = CONFIG_KIND[host];
    const hooks = renderJsonHooks({ kind, clientId, root, nodeBin, version, os, home,
      template: readTemplate(templateRoot, "hosts", kind, "hooks.json") });
    const server = renderJsonMcpServer({ clientId, root, nodeBin, version, os,
      templateServer: readTemplate(templateRoot, "hosts", kind, ".mcp.json").mcpServers?.openviking });
    const hooksFile = mergeJsonHooks({}, hooks, { kind });
    const mcpFile = mergeJsonMcp({}, server);
    const files = { hooks: hooksFile, mcp: mcpFile };
    if (host === "zcode") files.config = mergeZcode({}, hooksFile, mcpFile).config;
    return { files, registrations: [
      ...hookRegistrations(hooksFile.hooks, { host, client: clientId, os }),
      ...mcpRegistration(server, { host, client: clientId }),
    ] };
  }

  if (host === "claude") {
    const pluginHooks = readTemplate(templateRoot, "hooks", "hooks.json");
    const pluginMcp = readTemplate(templateRoot, ".mcp.json");
    const rootVar = ROOT_VARS.claude;
    const files = { pluginHooks, pluginMcp };
    const registrations = [
      ...hookRegistrations(pluginHooks.hooks, { host, client: clientId, os, rootVar }),
      ...mcpRegistration(pluginMcp.openviking, { host, client: clientId, rootVar }),
    ];
    if (options.statusline !== false) {
      const line = renderClaudeStatusline({ os, ovHome: d.ovHome, pluginId: options.pluginId });
      files.settings = { statusLine: { type: "command", command: line.command, padding: 0 } };
      if (line.launcher) files.statuslineLauncher = line.launcher.content;
      registrations.push({ host, client: clientId, role: "statusline", event: "", form: stringForm(host, os), command: line.command });
    }
    return { files, registrations };
  }

  if (host === "codex") {
    const pluginHooks = readTemplate(templateRoot, "hosts", "codex", "hooks.json");
    const pluginMcp = readTemplate(templateRoot, "hosts", "codex", ".mcp.json");
    const rootVar = ROOT_VARS.codex;
    return { files: { pluginHooks, pluginMcp }, registrations: [
      ...hookRegistrations(pluginHooks.hooks, { host, client: clientId, os, rootVar }),
      ...mcpRegistration(pluginMcp.mcpServers?.["openviking-memory"], { host, client: clientId, rootVar }),
    ] };
  }

  if (host === "kimicode") {
    // Kimi runs plugin hooks and MCP with the plugin root as cwd; the same literal runs under cmd.exe and sh.
    const manifest = readTemplate(templateRoot, "hosts", "kimicode", "kimi.plugin.json");
    const cwd = options.pluginDir || d.kimiPluginDir;
    const registrations = [];
    for (const hook of manifest.hooks || []) {
      registrations.push(compact({ host, client: clientId, role: "hook", event: hook.event, matcher: hook.matcher,
        form: stringForm(host, os), command: hook.command, cwd, timeoutMs: seconds(hook.timeout) }));
    }
    registrations.push(...mcpRegistration(manifest.mcpServers?.openviking, { host, client: clientId, cwd }));
    return { files: { manifest }, registrations };
  }

  if (MARKETPLACE_LABEL[host]) {
    const pluginDir = options.pluginDir || d.marketplacePluginDir;
    const exec = host === "qoder" ? options.qoderExec !== false : false;
    const pluginHooks = renderMarketplaceHooks({ host, os, pluginDir, exec,
      template: readTemplate(templateRoot, "hosts", host, "hooks.json") });
    const pluginMcp = readTemplate(templateRoot, "hosts", host, ".mcp.json");
    const marketplace = renderMarketplaceManifest({ label: MARKETPLACE_LABEL[host], version });
    const registrations = marketplacePluginRegistrations({ host, client: clientId, os, hooks: pluginHooks, mcp: pluginMcp });
    return { files: { pluginHooks, pluginMcp, marketplace }, registrations };
  }

  if (host === "antigravity") {
    const pluginDir = options.pluginDir || d.antigravityPluginDir;
    const rendered = renderAntigravityPlugin({ os, root, nodeBin, version, withMcp: options.antigravityMcp !== false,
      bareNode: options.bareNode !== false,
      template: readTemplate(templateRoot, "hosts", "antigravity", "hooks.json") });
    const files = { hooks: rendered.hooks };
    if (rendered.mcp) files.mcp = rendered.mcp;
    for (const [script, content] of Object.entries(rendered.launchers)) files[`launcher:${script}`] = content;
    const registrations = [];
    for (const events of Object.values(rendered.hooks)) {
      registrations.push(...hookRegistrations(events, { host, client: clientId, os, cwd: pluginDir }));
    }
    registrations.push(...mcpRegistration(rendered.mcp?.mcpServers?.openviking, { host, client: clientId }));
    return { files, registrations };
  }

  if (host === "opencode") {
    // A bare `node`: the plugin runs inside opencode.exe, so process.execPath would be OpenCode itself.
    const proxy = configPath(os, p.join(options.pluginDir || p.join(d.opencodeDir, "plugins", "openviking"), "servers", "mcp-proxy.mjs"));
    const config = JSON.parse(updateOpencodeConfig("{\n}\n", { pluginSpec: "", mcpProxy: proxy }));
    const server = config.mcp.openviking;
    return { files: { config }, registrations: [{ host, client: clientId, role: "mcp", event: "", form: "exec",
      command: server.command[0], args: server.command.slice(1) }] };
  }

  throw new Error(`Unknown host: ${host}`);
}

export function renderRegistrations(options) {
  return renderHost(options).registrations;
}

// Script names reclaim an entry from an older install written before the integration-id env prefix existed.
const OPENVIKING_HOOK_SCRIPTS = [
  "hook.mjs",
  "hook-entry.mjs",
  "session-start.mjs",
  "auto-recall.mjs",
  "auto-capture.mjs",
  "pre-compact.mjs",
  "session-end.mjs",
  "trae-auto-recall.mjs",
  "trae-auto-capture.mjs",
  "trae-cli-hook.mjs",
  "uri-guard.mjs",
  "claude-code-memory-plugin/scripts/session-start.mjs",
];

// The runtime path every registration of ours names, in either slash (JSON-escaped): the win32 forms carry no
// env prefix, and an OPENVIKING_HOME outside the profile need not contain "openviking".
const OWNED_RUNTIME_PATH = /agent-integrations(?:\/|\\\\)[^"/\\]+(?:\/|\\\\)scripts(?:\/|\\\\)(?:hook|uri-guard)\.mjs/u;

export function ownsHook(value) {
  const text = JSON.stringify(value || {});
  return text.includes("OPENVIKING_INTEGRATION_ID")
    || (text.includes("openviking") && OPENVIKING_HOOK_SCRIPTS.some((name) => text.includes(name)))
    || OWNED_RUNTIME_PATH.test(text);
}

// Events an earlier release installed and the templates no longer name; an install rewrites only template events.
const RETIRED_HOOK_EVENTS = {
  cursor: ["beforeShellExecution"],
  // Builds of the MiniMax Code adapter before its release registered SubagentStop.
  mcode: ["SubagentStop"],
};

/** `existing` hooks file with our entries replaced by `rendered`; foreign entries kept first. */
export function mergeJsonHooks(existing, rendered, { kind }) {
  const hooksConfig = { ...existing };
  hooksConfig.version = Number.isFinite(Number(hooksConfig.version)) ? Number(hooksConfig.version) : 1;
  hooksConfig.hooks = hooksConfig.hooks && typeof hooksConfig.hooks === "object" && !Array.isArray(hooksConfig.hooks)
    ? { ...hooksConfig.hooks } : {};
  for (const [event, entries] of Object.entries(rendered)) {
    const current = Array.isArray(hooksConfig.hooks[event]) ? hooksConfig.hooks[event] : [];
    hooksConfig.hooks[event] = [...current.filter((item) => !ownsHook(item)), ...entries];
  }
  for (const event of RETIRED_HOOK_EVENTS[kind] || []) {
    if (!Array.isArray(hooksConfig.hooks[event])) continue;
    const remaining = hooksConfig.hooks[event].filter((item) => !ownsHook(item));
    if (remaining.length) hooksConfig.hooks[event] = remaining;
    else delete hooksConfig.hooks[event];
  }
  return hooksConfig;
}

function isKnownLegacyOpenVikingServer(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.env?.OPENVIKING_INTEGRATION_ID === INTEGRATION_ID) return true;
  if (typeof value.url !== "string") return false;
  try {
    const url = new URL(value.url);
    const local = ["127.0.0.1", "localhost", "::1"].includes(url.hostname)
      && url.port === "1933" && url.pathname.replace(/\/$/u, "") === "/mcp";
    const managed = url.pathname.replace(/\/$/u, "") === "/openviking/mcp" && Boolean(managedServiceAt(url));
    return local || managed;
  } catch {
    return false;
  }
}

export function mergeJsonMcp(existing, server) {
  const mcp = { ...existing };
  mcp.mcpServers = mcp.mcpServers && typeof mcp.mcpServers === "object" && !Array.isArray(mcp.mcpServers)
    ? { ...mcp.mcpServers } : {};
  // Migrate only the exact OpenViking endpoints published by the earlier manual
  // guides. A coincidentally named third-party server must remain untouched.
  if (isKnownLegacyOpenVikingServer(mcp.mcpServers["ov-mcp-server"])) {
    delete mcp.mcpServers["ov-mcp-server"];
  }
  mcp.mcpServers.openviking = server;
  return mcp;
}

/** Returns the server names it left alone because a server of that name exists and is not ours. */
export function mergeZcode(existing, hooksFile, mcpFile) {
  const config = { ...existing };
  const skipped = [];
  if (hooksFile) {
    config.hooks = { ...(config.hooks || {}) };
    config.hooks.enabled = true;
    config.hooks.events = { ...(config.hooks.events || {}) };
    for (const [event, handlers] of Object.entries(hooksFile.hooks || {})) {
      const kept = (config.hooks.events[event] || []).filter((group) => !ownsHook(group));
      config.hooks.events[event] = [...kept, ...handlers];
    }
  }
  if (mcpFile) {
    const incoming = { ...(mcpFile.mcpServers || {}) };
    if (mcpFile.openviking) incoming.openviking = mcpFile.openviking;
    config.mcp = { ...(config.mcp || {}) };
    config.mcp.servers = { ...(config.mcp.servers || {}) };
    for (const [name, server] of Object.entries(incoming)) {
      const current = config.mcp.servers[name];
      // Only replace an entry that does not exist yet or is already ours.
      if (current && !JSON.stringify(current).includes(INTEGRATION_ID)) {
        skipped.push(name);
        continue;
      }
      config.mcp.servers[name] = server;
    }
  }
  return { config, skipped };
}
