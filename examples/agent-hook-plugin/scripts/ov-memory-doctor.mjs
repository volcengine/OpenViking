#!/usr/bin/env node

/**
 * Client-side diagnostics for the hook hosts.
 *
 * Cursor, TRAE, TRAE CN, ZCode, GitHub Copilot and MiniMax Code are installed by writing into
 * the host's own configuration files rather than through a plugin marketplace,
 * so what can go wrong is different from Claude Code's and Codex's: the host
 * config may have lost the OpenViking entries, the assembled runtime beside the
 * integration may be missing or stale, or the client may simply never have
 * been installed.
 * Antigravity, Kimi Code, CodeBuddy Code and Qoder CLI load a plugin directory
 * instead, where the equivalent failure is a plugin the host never registered.
 * The configuration and connection sections are the ones every harness shares.
 * Claude Code and Codex have doctors of their own, and this script hands over
 * to them.
 *
 * Usage:
 *   node ov-memory-doctor.mjs [<client>] [--json] [--offline] [--timeout <ms>] [--no-color]
 *
 * The client defaults to the one this copy was installed for, else the host
 * the environment names. Exit code 1 when any check fails, 0 otherwise. Never
 * prints a full api key.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadAgentHookConfig } from "../lib/agent-hook-runtime.mjs";
import { userHome, userOvDir } from "../lib/home.mjs";
import {
  createOvcliHint,
  credentialSources,
  existsPath,
  fmtAge,
  fmtBytes,
  hasInstallerHook,
  homeShort,
  hookScriptPaths,
  inspectConfigFiles,
  installHint,
  inspectJsonFile,
  reportCredentials,
  reportPeer,
  reportTimeouts,
  reportToggles,
  runDoctor,
  scanDebugLog,
  sweepEnv,
  tryJson,
} from "../lib/doctor-core.mjs";

const PLUGIN_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
// The doctor is a process entry: the platform and home are read once, here.
const PLATFORM = process.platform;
const HOME_DIR = userHome();
const REQUIRED_PLUGIN_FILES = ["scripts/hook.mjs", "scripts/uri-guard.mjs", "servers/mcp-proxy.mjs", "hosts/index.mjs"];
const SKILLS = ["openviking-memory", "openviking-skills", "ov-experience-memory", "openviking-rule-search", "ov-memory-doctor"];

// Kimi Code, CodeBuddy Code and Qoder CLI load a plugin in their own format,
// with this integration two levels inside it.
const hostPlugin = (...rest) => resolvePath(PLUGIN_ROOT, "..", "..", ...rest);
const antigravityPlugin = (...rest) => join(HOME_DIR, ".gemini", "config", "plugins", "openviking-memory", ...rest);
const kiloHome = (...rest) => join(process.env.XDG_CONFIG_HOME || join(HOME_DIR, ".config"), "kilo", ...rest);
const copilotHome = (...rest) => join(process.env.COPILOT_HOME || join(HOME_DIR, ".copilot"), ...rest);
const minimaxHome = (...rest) => join(process.env.MINIMAX_DATA_DIR || join(HOME_DIR, ".minimax"), ...rest);
// CodeBuddy Code and Qoder CLI run an installed plugin from a versioned copy in
// their cache. Uninstalling marks that copy orphaned instead of deleting it,
// and disabling only flips the plugin's enabledPlugins entry.
const hostLoaded = (...configDirs) => configDirs.some((dir) => {
  const cache = join(dir, "plugins", "cache", "openviking", "openviking-memory");
  let versions = [];
  try {
    versions = readdirSync(cache);
  } catch {}
  return versions.some((version) => !existsPath(join(cache, version, ".orphaned_at")))
    && tryJson(join(dir, "settings.json"))?.enabledPlugins?.["openviking-memory@openviking"] !== false;
});

/**
 * TRAE's MCP file lives in the editor's user directory: `~/Library/Application
 * Support/<app>/User` on macOS, `%APPDATA%\\<app>\\User` on Windows (the VS Code
 * fork layout; host-trae report), `~/.trae[-cn]` elsewhere.
 */
function traeMcpPath(app, dotDir) {
  if (PLATFORM === "darwin") return join(HOME_DIR, "Library", "Application Support", app, "User", "mcp.json");
  if (PLATFORM === "win32") return join(process.env.APPDATA || join(HOME_DIR, "AppData", "Roaming"), app, "User", "mcp.json");
  return join(HOME_DIR, dotDir, "mcp.json");
}

/**
 * Where each client keeps what the installer writes.
 *
 * ZCode reads hooks and MCP out of one config file; Cursor and TRAE keep them
 * apart, and TRAE's MCP path is the editor's platform-specific user directory.
 * A client with a `manifest` loads a host plugin that carries its own hooks and
 * MCP server, and `registered` says whether the host took it in. No client
 * names timeout budgets: each hook's requests share one deadline its host
 * adapter sets inside the hook's timeout, so no knob can make one outlive it.
 */
const CLIENTS = {
  cursor: {
    cliName: "cursor",
    launcherHint: "Cursor",
    hooks: () => join(HOME_DIR, ".cursor", "hooks.json"),
    mcp: () => join(HOME_DIR, ".cursor", "mcp.json"),
    skills: () => join(HOME_DIR, ".cursor", "skills"),
    extras: () => [join(HOME_DIR, ".cursor", "rules", "openviking-memory.mdc")],
  },
  trae: {
    cliName: "trae",
    launcherHint: "TRAE",
    hooks: () => join(HOME_DIR, ".trae", "hooks.json"),
    mcp: () => traeMcpPath("Trae", ".trae"),
    skills: () => join(HOME_DIR, ".trae", "skills"),
  },
  "trae-cn": {
    cliName: "trae",
    launcherHint: "TRAE CN",
    hooks: () => join(HOME_DIR, ".trae-cn", "hooks.json"),
    mcp: () => traeMcpPath("Trae CN", ".trae-cn"),
    skills: () => join(HOME_DIR, ".trae-cn", "skills"),
  },
  zcode: {
    cliName: "zcode",
    launcherHint: "ZCode",
    hooks: () => join(HOME_DIR, ".zcode", "cli", "config.json"),
    mcp: () => join(HOME_DIR, ".zcode", "cli", "config.json"),
    skills: () => join(HOME_DIR, ".zcode", "skills"),
  },
  antigravity: {
    cliName: "agy",
    launcherHint: "Antigravity",
    // The plugin directory is wholly ours: its hooks.json names our script and
    // carries no installer tag (the win32 form runs ./scripts/hook.mjs from the plugin dir).
    ownsPluginDir: true,
    hooks: () => antigravityPlugin("hooks.json"),
    mcp: () => antigravityPlugin("mcp_config.json"),
    skills: () => antigravityPlugin("skills"),
  },
  copilot: {
    cliName: "copilot",
    launcherHint: "GitHub Copilot",
    hooks: () => copilotHome("hooks", "openviking-copilot.json"),
    mcp: () => copilotHome("mcp-config.json"),
    skills: () => copilotHome("skills"),
  },
  mcode: {
    cliName: "mcode",
    launcherHint: "MiniMax Code",
    // MiniMax Code passes hook processes a fixed set of environment variables, so OPENVIKING_DEBUG never arrives.
    debugHint: 'set "debug": true under plugin.mcode in ovcli.conf',
    hooks: () => minimaxHome("hooks.json"),
    mcp: () => minimaxHome("mcp.json"),
    skills: () => minimaxHome("skills"),
  },
  kilo: {
    cliName: "kilo",
    launcherHint: "Kilo Code",
    loader: () => kiloHome("plugin", "openviking.js"),
    skills: () => kiloHome("skills"),
  },
  kimicode: {
    cliName: "kimi",
    launcherHint: "Kimi Code",
    manifest: () => hostPlugin("kimi.plugin.json"),
    hooks: () => hostPlugin("kimi.plugin.json"),
    mcp: () => hostPlugin("kimi.plugin.json"),
    skills: () => hostPlugin("skills"),
    registered: () => {
      // Beside managed/, so it is found wherever KIMI_CODE_HOME put the plugin.
      const plugins = tryJson(hostPlugin("..", "..", "installed.json"))?.plugins;
      return Array.isArray(plugins) && plugins.some((plugin) => plugin?.id === "openviking-memory" && plugin.enabled !== false);
    },
  },
  codebuddy: {
    cliName: "codebuddy",
    launcherHint: "CodeBuddy Code",
    manifest: () => hostPlugin(".codebuddy-plugin", "plugin.json"),
    hooks: () => hostPlugin("hooks", "hooks.json"),
    mcp: () => hostPlugin(".mcp.json"),
    skills: () => hostPlugin("skills"),
    registered: () => hostLoaded(join(HOME_DIR, ".codebuddy")),
  },
  qoder: {
    cliName: "qodercli",
    launcherHint: "Qoder CLI",
    manifest: () => hostPlugin(".qoder-plugin", "plugin.json"),
    hooks: () => hostPlugin("hooks", "hooks.json"),
    mcp: () => hostPlugin(".mcp.json"),
    skills: () => hostPlugin("skills"),
    registered: () => hostLoaded(
      process.env.QODER_CONFIG_DIR || join(HOME_DIR, ".qoder"),
      process.env.QODERCN_CONFIG_DIR || join(HOME_DIR, ".qoder-cn"),
    ),
  },
};

/**
 * The client this copy serves: the argument, the install manifest, or the
 * directory an installed copy sits in, which is named after its client.
 */
function resolveClient(argv) {
  const named = argv.find((arg) => CLIENTS[arg]);
  if (named) return named;
  const installed = tryJson(join(PLUGIN_ROOT, "integration.json"))?.client;
  if (CLIENTS[installed]) return installed;
  return CLIENTS[basename(PLUGIN_ROOT)] ? basename(PLUGIN_ROOT) : "cursor";
}

// The hosts with a doctor of their own, under the names a user may pass.
const OWN_DOCTORS = { "claude-code": "claude-code", claude: "claude-code", codex: "codex" };

/**
 * Claude Code or Codex, when nothing names one of the clients above: the
 * argument, else where this copy sits, else what the host puts in the
 * environment of the commands it runs.
 */
function ownDoctorHost(argv) {
  const named = argv.find((arg) => OWN_DOCTORS[arg] || CLIENTS[arg]);
  if (named) return OWN_DOCTORS[named] || "";
  if (CLIENTS[tryJson(join(PLUGIN_ROOT, "integration.json"))?.client] || CLIENTS[basename(PLUGIN_ROOT)]) return "";
  const under = (dir) => Boolean(dir) && `${PLUGIN_ROOT}${sep}`.startsWith(`${resolvePath(dir)}${sep}`);
  const env = process.env;
  if (under(env.CLAUDE_CONFIG_DIR) || PLUGIN_ROOT.includes(`${sep}.claude${sep}`)) return "claude-code";
  if (under(env.CODEX_HOME) || PLUGIN_ROOT.includes(`${sep}.codex${sep}`)) return "codex";
  if (env.CLAUDECODE || env.CLAUDE_PLUGIN_ROOT) return "claude-code";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.PLUGIN_ROOT) return "codex";
  return "";
}

const CLIENT = resolveClient(process.argv.slice(2));
const SPEC = CLIENTS[CLIENT];
// TRAE CN is served by the TRAE host directory.
const HOST_DIR = CLIENT === "trae-cn" ? "trae" : CLIENT;

function hookStateDir() {
  const root = process.env.OPENVIKING_HOOK_STATE_DIR || join(userOvDir(), "hook-state");
  return join(root, CLIENT);
}

function checkInstall(report) {
  report.section("Plugin install");
  const manifestPath = SPEC.manifest ? SPEC.manifest() : join(PLUGIN_ROOT, "plugin.json");
  const manifest = tryJson(manifestPath);
  const installed = tryJson(join(PLUGIN_ROOT, "integration.json"));
  report.info(`running from ${homeShort(PLUGIN_ROOT)} (version ${manifest?.version || "?"}, client ${CLIENT})`);
  if (installed?.client && installed.client !== CLIENT) {
    report.warn(`this copy was installed for ${installed.client}, not ${CLIENT}`, "", `run the ${installed.client} copy, or pass the client name as an argument`);
  }

  const missing = [...REQUIRED_PLUGIN_FILES, `hosts/${HOST_DIR}/host.mjs`].filter((rel) => !existsPath(join(PLUGIN_ROOT, rel)));
  if (!manifest) missing.unshift(relative(PLUGIN_ROOT, manifestPath));
  if (missing.length) report.fail("plugin files missing", missing.join(", "), installHint(CLIENT, PLATFORM));
  else report.ok("plugin files present (hook entry, URI guard, MCP proxy, host module)");

  // An absent runtime is ERR_MODULE_NOT_FOUND on the first hook, which the host
  // reports as nothing at all.
  const shared = join(PLUGIN_ROOT, "lib");
  const modules = existsPath(shared) ? readdirSync(shared).filter((name) => name.endsWith(".mjs")) : [];
  if (!modules.length) report.fail("the shared runtime is missing from this integration", homeShort(shared), `re-run the installer with --harness ${CLIENT}`);
  else report.ok(`shared runtime: ${modules.length} modules in ${homeShort(shared)}`);
  if (SPEC.loader) {
    const loader = SPEC.loader();
    const entry = join(PLUGIN_ROOT, "hosts", HOST_DIR, "plugin.mjs");
    const expected = `export { default } from ${JSON.stringify(pathToFileURL(entry).href)};`;
    if (!existsPath(entry) || !existsPath(loader) || readFileSync(loader, "utf8").trim() !== expected) {
      report.fail(`${SPEC.launcherHint} plugin loader is missing or changed`, homeShort(loader), `check the file and re-run the installer with --harness ${CLIENT}`);
    } else report.ok(`plugin loader in ${homeShort(loader)}`);
  } else checkRegistration(report, installed);
  checkSkills(report);
}

function checkRegistration(report, installed) {
  if (!SPEC.manifest && !existsPath(join(PLUGIN_ROOT, "hosts", HOST_DIR, "hooks.json"))) {
    report.fail(`no hooks template for ${CLIENT}`, "", "re-run the installer");
  }
  if (SPEC.registered && !SPEC.registered()) {
    report.fail(`${SPEC.launcherHint} has not loaded this plugin`, "it is assembled on disk, but the host's plugin registry does not list it as installed and enabled", `re-run the installer with --harness ${CLIENT}`);
  }

  const hooksPath = SPEC.hooks();
  const hooks = inspectJsonFile(hooksPath);
  if (!hooks.exists) report.fail(`${homeShort(hooksPath)} not found`, `${SPEC.launcherHint} has no hook configuration on this machine`, `re-run the installer with --harness ${CLIENT}`);
  else if (!hooks.ok) report.fail(`${homeShort(hooksPath)} cannot be parsed`, hooks.error, "fix the JSON; the installer refuses to overwrite a file it cannot read");
  else {
    const text = JSON.stringify(hooks.data);
    const declared = hooks.data.hooks?.events || hooks.data.hooks || hooks.data["openviking-memory"] || {};
    const events = Array.isArray(declared) ? declared.map((hook) => hook?.event) : Object.keys(declared);
    // A file shared with the user's own hooks is told apart by the installer's
    // tag, or on Windows by our hook script's path; a host plugin's hooks are
    // all ours and name the script directly.
    if (!((SPEC.manifest || SPEC.ownsPluginDir) ? text.includes("scripts/hook.mjs") : hasInstallerHook(text))) report.fail(`${homeShort(hooksPath)} has no OpenViking hooks`, `events present: ${events.join(", ") || "(none)"}`, `re-run the installer with --harness ${CLIENT}`);
    else {
      report.ok(`hooks in ${homeShort(hooksPath)}: ${events.join(", ")}`);
      if (!text.includes("scripts/hook.mjs")) report.warn("the installed hook commands do not name scripts/hook.mjs", "they were written by an older installer", "re-run the installer");
      if (CLIENT === "zcode" && hooks.data.hooks?.enabled !== true) report.fail("ZCode's hook runner is off", "config.json has hooks.enabled != true, so no hook fires", "re-run the installer, or set hooks.enabled = true");
      if (CLIENT === "mcode" && hooks.data.enabled !== true) report.fail("MiniMax Code's user hooks are off", "hooks.json has enabled != true, so no hook fires", 're-run the installer, or set "enabled": true in hooks.json');
    }
    for (const script of hookScriptPaths(hooks.data, { home: HOME_DIR })) {
      if (!existsPath(script)) report.fail("an installed hook names a script that is not on disk", script, "re-run the installer");
    }
  }

  const mcpPath = SPEC.mcp();
  const mcp = inspectJsonFile(mcpPath);
  const server = mcp.ok ? (mcp.data.mcpServers?.openviking || mcp.data.mcp?.servers?.openviking) : null;
  if (installed?.capabilities && !installed.capabilities.includes("mcp")) {
    report.info("the installer wrote no MCP server: the 'openviking' server registered before it is the only one");
  } else if (!mcp.exists) report.warn(`${homeShort(mcpPath)} not found`, "the OpenViking MCP tools are not wired up", `re-run the installer with --harness ${CLIENT}`);
  else if (!mcp.ok) report.fail(`${homeShort(mcpPath)} cannot be parsed`, mcp.error, "fix the JSON");
  else if (!server) report.fail(`no 'openviking' MCP server in ${homeShort(mcpPath)}`, "", `re-run the installer with --harness ${CLIENT}`);
  else {
    report.ok(`MCP server 'openviking' in ${homeShort(mcpPath)}`);
    const proxy = Array.isArray(server.args) ? server.args.find((arg) => String(arg).endsWith("mcp-proxy.mjs")) : "";
    // A host plugin names its proxy relative to the plugin root.
    if (proxy && isAbsolute(proxy) && !existsPath(proxy)) report.fail("the MCP server points at a proxy that is not on disk", proxy, "re-run the installer");
    if (server.env?.OPENVIKING_HOOK_SOURCE && server.env.OPENVIKING_HOOK_SOURCE !== CLIENT) {
      report.warn(`the MCP server is tagged for ${server.env.OPENVIKING_HOOK_SOURCE}`, `this copy serves ${CLIENT}; the proxy reads its configuration under the tagged client`, "re-run the installer");
    }
  }
}

function checkSkills(report) {
  const skillsDir = SPEC.skills();
  const absent = SKILLS.filter((skill) => !existsPath(join(skillsDir, skill, "SKILL.md")));
  if (absent.length) report.warn(`skills missing from ${homeShort(skillsDir)}`, absent.join(", "), `re-run the installer with --harness ${CLIENT}`);
  else report.ok(`${SKILLS.length} skills in ${homeShort(skillsDir)}`);
  for (const extra of SPEC.extras?.() || []) {
    if (!existsPath(extra)) report.warn(`${homeShort(extra)} is missing`, "", `re-run the installer with --harness ${CLIENT}`);
  }
}

function checkConfig(report, cfg, host) {
  report.section("Configuration");
  const { cliConf, ovConf } = inspectConfigFiles(report, host);
  if (!cliConf.ok && !ovConf.ok && !(process.env.OPENVIKING_URL || process.env.OPENVIKING_BASE_URL)) {
    report.fail("no usable config — the plugin falls back to http://127.0.0.1:1933 with no key", "", createOvcliHint(PLATFORM));
  }
  const keyInfo = reportCredentials(report, cfg, credentialSources(cfg, cliConf, ovConf), { account: cfg.account, user: cfg.user });
  report.info(`auth mode ${cfg.authMode} (identity headers ${cfg.sendIdentityHeaders ? "sent" : "not sent"})`);
  const peer = reportPeer(report, cfg);
  reportTimeouts(report, cfg, host);

  const toggles = [
    `auto-recall ${cfg.autoRecall ? "on" : "OFF"}`,
    `auto-capture ${cfg.autoCapture ? "on" : "OFF"}`,
    `write path ${cfg.writePathAsync ? "async" : "sync"}`,
  ];
  reportToggles(report, cfg, host, toggles);

  sweepEnv(report, cfg, host);
  return { keyInfo, peer, ovConf };
}

function checkActivity(report, cfg, connection) {
  report.section("Recent activity");
  const dir = hookStateDir();
  let states = [];
  try {
    states = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => {
      const path = join(dir, name);
      return { name, mtimeMs: statSync(path).mtimeMs, data: tryJson(path) };
    }).sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    report.info(`no hook state in ${homeShort(dir)} yet — no ${SPEC.launcherHint} hook has run (or OPENVIKING_HOOK_STATE_DIR points elsewhere)`);
  }
  if (states.length) {
    const newest = states[0];
    report.info(`${states.length} session state file(s) in ${homeShort(dir)}; newest ${fmtAge(newest.mtimeMs)}`);
    const captured = states.filter((state) => (state.data?.capturedHashes?.length || state.data?.capturedTurnIds?.length || 0) > 0);
    if (states.length > 3 && !captured.length) {
      report.warn("no session has ever captured a turn", "the Stop hook runs but never appends messages", `check the Connection section; ${SPEC.debugHint || "set OPENVIKING_DEBUG=1"} and read the hook log`);
    }
    if (newest.data?.recallBlock === null) report.info("the last prompt recalled nothing — an empty context space, or a failed request the log will name");
  }

  const log = scanDebugLog(cfg.debugLogPath);
  if (!log.exists) {
    report.info(`no hook log at ${homeShort(cfg.debugLogPath)}${cfg.debug ? ` — debug is on but no hook has run since; if a ${SPEC.launcherHint} turn ran, hooks are not being spawned` : ""}`);
  } else {
    report.info(`hook log ${homeShort(log.path)} — ${fmtBytes(log.size)}, last write ${fmtAge(log.mtimeMs)}, hooks seen: ${log.hooks.join(", ") || "(none)"}`);
    if (log.recentErrors.length) report.warn(`hook errors in the last day of logging (${log.recentErrors.length} shown)`, log.recentErrors.map((e) => `${e.ts} ${e.hook}/${e.stage}: ${e.message}`).join("\n"));
  }
  if (connection?.summary?.reachable === false) report.info("captures that fail are queued on disk and replayed at the next session start");
}

const HOST = {
  harness: CLIENT,
  pluginRoot: PLUGIN_ROOT,
  cliName: SPEC.cliName,
  launcherHint: SPEC.launcherHint,
  debugHint: SPEC.debugHint,
  loadConfig: () => loadAgentHookConfig(CLIENT),
  checkInstall,
  checkConfig,
  checkActivity,
  resolveIdentity: (cfg) => ({ account: cfg.account, user: cfg.user }),
  extraResolved: (cfg) => ({ client: CLIENT, credentialSource: cfg.credentialSource, authMode: cfg.authMode }),
};

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

const handover = isDirectRun() ? ownDoctorHost(process.argv.slice(2)) : "";
if (handover) {
  const args = process.argv.slice(2).filter((arg) => !OWN_DOCTORS[arg]);
  const run = spawnSync(process.execPath, [join(PLUGIN_ROOT, "hosts", handover, "ov-memory-doctor.mjs"), ...args], { stdio: "inherit" });
  if (run.error) console.error("ov-memory-doctor failed:", run.error.message);
  process.exit(run.status ?? 2);
} else if (isDirectRun()) {
  runDoctor(HOST).catch((err) => {
    console.error("ov-memory-doctor failed:", err?.stack || err?.message || err);
    process.exit(2);
  });
}
