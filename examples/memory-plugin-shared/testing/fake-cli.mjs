/**
 * Stand-ins for the agent CLIs an install talks to, for install.sh and the
 * Node engine alike, on Linux and on Windows.
 *
 * Each fake is a shim on PATH plus a JSON spec beside it. Every run appends
 * `{"cli","argv","cwd"}` to the file named by OPENVIKING_FAKE_CLI_LOG, and the
 * stateful ones (a marketplace added and then listed, a plugin installed and
 * then listed) keep their state as JSON under OPENVIKING_FAKE_CLI_STATE, so a
 * second install sees what the first one left.
 *
 * Shapes on disk:
 *   POSIX  <bin>/<name>      `#!<node>` script that loads this module
 *   win32  <bin>/<name>.cmd  `@"<node>" "%~dp0.fake\<name>.mjs" %*`, which
 *                            cli-launch runs through `cmd.exe /d /s /c`
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stripTomlTable } from "../installer/hosts/codex.mjs";

const SELF = fileURLToPath(import.meta.url);

/** The marketplace name every plugin host registers ours under (catalog DEFAULT_MARKETPLACE_NAME). */
const MARKETPLACE = "openviking";

/**
 * One entry per CLI an install may start; each returns the spec
 * `installFakeCli` writes. Versions are above every floor in catalog
 * VERSION_FLOORS, so a default fake takes the newest code path.
 */
export const FAKES = {
  claude: (opts = {}) => ({ behavior: "plugin-host", sub: "plugin", version: "2.1.300 (Claude Code)", ...opts }),
  codex: (opts = {}) => ({ behavior: "plugin-host", sub: "plugin", version: "codex-cli 0.130.0", ...opts }),
  qodercli: (opts = {}) => ({ behavior: "plugin-host", sub: "plugins", version: "1.2.0", ...opts }),
  qoderclicn: (opts = {}) => ({ behavior: "plugin-host", sub: "plugins", version: "1.2.0", ...opts }),
  codebuddy: (opts = {}) => ({ behavior: "plugin-host", sub: "plugin", version: "2.20.0", ...opts }),
  opencode: (opts = {}) => ({ behavior: "simple", version: "1.0.100", ...opts }),
  pi: (opts = {}) => ({ behavior: "simple", version: "0.70.0", ...opts }),
  dsh: (opts = {}) => ({ behavior: "dsh", version: "dsh 1.4.0", ...opts }),
  npm: (opts = {}) => ({ behavior: "npm", version: "10.9.2", ...opts }),
  kimi: (opts = {}) => ({ behavior: "simple", version: "kimi 1.0.0", ...opts }),
  agy: (opts = {}) => ({ behavior: "simple", version: "1.0.0", ...opts }),
  ov: (opts = {}) => ({ behavior: "ov", version: "ov 0.0.0-test", ...opts }),
};

const isWindows = (os) => os === "win32";

function writeText(file, text, mode) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, mode === undefined ? undefined : { mode });
}

// The ESM entry a Windows shim starts: it hands the spec to runFakeCli.
function entryModule(specFile) {
  return `import { runFakeCli } from ${JSON.stringify(pathToFileURL(SELF).href)};\n`
    + `await runFakeCli(${JSON.stringify(specFile)});\n`;
}

/**
 * Put a fake `name` on `binDir`. `spec` comes from FAKES[name]() or is written
 * by hand: `{ behavior, version, sub, responses, stdout, stderr, exit, ... }`.
 * `responses` = `[{ prefix, stdout, stderr, exit }]`, first match wins,
 * ahead of the behaviour. `os` picks the shim shape, never the behaviour.
 */
export function installFakeCli(binDir, name, spec = {}) {
  const { os = process.platform, execPath = process.execPath, ...rest } = spec;
  const base = FAKES[name] && !spec.behavior ? FAKES[name]() : {};
  const resolved = { ...base, ...rest, name, os };
  const specFile = path.join(binDir, ".fake", `${name}.json`);
  writeText(specFile, `${JSON.stringify(resolved, null, 2)}\n`);

  if (!isWindows(os)) {
    const file = path.join(binDir, name);
    // CommonJS with a dynamic import: an extensionless file is not loaded as ESM.
    writeText(file, `#!${execPath}\n`
      + `import(require("node:url").pathToFileURL(${JSON.stringify(SELF)}).href)`
      + `.then((m) => m.runFakeCli(${JSON.stringify(specFile)}));\n`, 0o755);
    return { path: file, specFile };
  }

  const file = path.join(binDir, `${name}.cmd`);
  writeText(path.join(binDir, ".fake", `${name}.mjs`), entryModule(specFile));
  writeText(file, `@"${execPath}" "%~dp0.fake\\${name}.mjs" %*\r\n`);
  return { path: file, specFile };
}

/** Install several fakes: `{ name: spec | true }`; `false`/`null` skips one. */
export function installFakes(binDir, fakes, { os = process.platform } = {}) {
  const out = {};
  for (const [name, spec] of Object.entries(fakes)) {
    if (spec === false || spec === null || spec === undefined) continue;
    out[name] = installFakeCli(binDir, name, { os, ...(spec === true ? {} : spec) });
  }
  return out;
}

/** The calls a log holds, oldest first; an absent log is no calls. */
export function readCliLog(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------
// The fake at run time.

function loadState(spec) {
  const dir = process.env.OPENVIKING_FAKE_CLI_STATE;
  if (!dir) return { file: null, value: {} };
  const file = path.join(dir, `${spec.name}.json`);
  try {
    return { file, value: JSON.parse(readFileSync(file, "utf8")) };
  } catch {
    return { file, value: {} };
  }
}

function saveState(state) {
  if (!state.file) return;
  mkdirSync(path.dirname(state.file), { recursive: true });
  const tmp = `${state.file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state.value, null, 2)}\n`);
  renameSync(tmp, state.file);
}

const matches = (response, argv) => response.prefix.every((a, i) => a === argv[i]);

const result = (stdout = "", exit = 0, stderr = "") => ({ stdout, stderr, exit });

/** The files the installer reads what is installed from; only with a state directory, so in a test's own home. */
function writeHostRecords(spec, state) {
  if (!state.file) return;
  const { marketplaces = [], plugins = [] } = state.value;
  const json = (file, value) => writeText(file, `${JSON.stringify(value, null, 2)}\n`);
  if (spec.name === "claude") {
    const dir = path.join(homedir(), ".claude", "plugins");
    json(path.join(dir, "installed_plugins.json"), { version: 2, plugins: Object.fromEntries(plugins.map((id) => [id, [{ scope: "user" }]])) });
    json(path.join(dir, "known_marketplaces.json"), Object.fromEntries(marketplaces.map((m) => [m.name, { source: { source: "directory", path: m.path } }])));
  }
  if (spec.name === "codex") {
    const file = path.join(homedir(), ".codex", "config.toml");
    let text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (!plugins.length) text = stripTomlTable(text, `plugins."openviking-memory@${MARKETPLACE}"`);
    text = stripTomlTable(text, `marketplaces.${MARKETPLACE}`);
    writeText(file, `${text}${marketplaces.map((m) => `\n[marketplaces.${m.name}]\nsource = ${JSON.stringify(m.path)}\n`).join("")}`);
  }
}

// A Claude/Codex/CodeBuddy/Qoder-style `<sub> marketplace|install|list ...`.
function pluginHost(spec, argv, state) {
  if (argv[0] === "--version" || argv[0] === "-v") return result(`${spec.version}\n`);
  if (argv[0] === "mcp") return argv[1] === "list" ? result("No MCP servers configured.\n") : result("", 1, "No MCP server found\n");
  if (argv[0] !== spec.sub && argv[0] !== "plugin" && argv[0] !== "plugins") return result();
  const rest = argv.slice(1);
  const s = state.value;
  s.marketplaces ??= [];
  s.plugins ??= [];
  const op = rest[0];
  if (op === undefined || op === "--help" || op === "help" || op === "-h") {
    return result(`Usage: ${spec.name} ${argv[0]} [command]\n\nCommands:\n  marketplace\n  install\n  uninstall\n  list\n`);
  }
  if (op === "marketplace") {
    const action = rest[1];
    if (action === "list") {
      if (rest.includes("--json")) return result(`${JSON.stringify(s.marketplaces)}\n`);
      return result(s.marketplaces.map((m) => `  ${m.name}  ${m.path}\n`).join("") || "No marketplaces configured\n");
    }
    if (action === "add") {
      const source = rest[2];
      if (!source) return result("", 1, "marketplace add: missing source\n");
      if (path.isAbsolute(source) && !existsSync(source)) return result("", 1, `marketplace add: ${source} does not exist\n`);
      s.marketplaces = s.marketplaces.filter((m) => m.name !== MARKETPLACE).concat({ name: MARKETPLACE, path: source });
      saveState(state);
      return result(`Successfully added marketplace: ${MARKETPLACE}\n`);
    }
    if (action === "remove" || action === "rm") {
      const before = s.marketplaces.length;
      s.marketplaces = s.marketplaces.filter((m) => m.name !== rest[2]);
      saveState(state);
      return before === s.marketplaces.length ? result("", 1, `Marketplace '${rest[2]}' not found\n`) : result(`Removed ${rest[2]}\n`);
    }
    if (action === "update" || action === "upgrade") {
      const name = rest[2] || MARKETPLACE;
      return s.marketplaces.some((m) => m.name === name) ? result(`Updated ${name}\n`) : result("", 1, `Marketplace '${name}' not found\n`);
    }
    return result();
  }
  const id = rest.slice(1).find((arg) => !arg.startsWith("-") && arg !== "user");
  if (op === "install" || op === "add" || op === "i") {
    if (!id) return result("", 1, "install: missing plugin\n");
    if (!s.plugins.includes(id)) s.plugins.push(id);
    saveState(state);
    return result(`Installed ${id}\n`);
  }
  if (op === "uninstall" || op === "remove" || op === "rm") {
    const before = s.plugins.length;
    s.plugins = s.plugins.filter((p) => p !== id);
    saveState(state);
    return before === s.plugins.length ? result("", 1, `Plugin '${id}' is not installed\n`) : result(`Uninstalled ${id}\n`);
  }
  if (op === "list" || op === "ls") {
    if (rest.includes("--json")) return result(`${JSON.stringify(s.plugins.map((p) => ({ id: p, enabled: true })))}\n`);
    return result(s.plugins.map((p) => `  ${p}\n`).join("") || "No plugins installed\n");
  }
  return result();
}

/** The profile's manifest, where the installer looks for the plugin. */
function writeDshProfile(state, profile) {
  if (!state.file) return;
  const dependencies = Object.fromEntries(state.value[profile].map((spec) => [spec.replace(/(.)@[^@/]*$/u, "$1"), "latest"]));
  writeText(path.join(homedir(), ".dsh", "profiles", profile, "package.json"), `${JSON.stringify({ dependencies }, null, 2)}\n`);
}

// `dsh plugin [--profile <p>] add|ls|rm <spec>`.
function dsh(spec, argv, state) {
  if (argv[0] === "--version" || argv[0] === "-v") return result(`${spec.version}\n`);
  if (argv[0] !== "plugin") return result();
  const rest = argv.slice(1);
  let profile = "web";
  const at = rest.indexOf("--profile");
  if (at >= 0) {
    profile = rest[at + 1];
    rest.splice(at, 2);
  }
  const s = state.value;
  s[profile] ??= [];
  const [op, pkg] = rest;
  if (op === "add") {
    if (!s[profile].includes(pkg)) s[profile].push(pkg);
    saveState(state);
    writeDshProfile(state, profile);
    return result(`Added ${pkg} to ${profile}\n`);
  }
  if (op === "rm" || op === "remove") {
    s[profile] = s[profile].filter((p) => p !== pkg && !p.startsWith(`${pkg}@`));
    saveState(state);
    writeDshProfile(state, profile);
    return result();
  }
  if (op === "ls" || op === "list") return result(s[profile].map((p) => `${p}\n`).join(""));
  return result();
}

// `npm prefix -g`, `npm install -g <pkg> [--prefix p]`, `npm ci` and the rest.
function npm(spec, argv, shimDir) {
  if (argv[0] === "--version" || argv[0] === "-v") return result(`${spec.version}\n`);
  const prefixAt = argv.indexOf("--prefix");
  const prefix = prefixAt >= 0 ? argv[prefixAt + 1] : path.join(shimDir, "npm-global");
  const global = argv.includes("-g") || argv.includes("--global") || prefixAt >= 0;
  if (argv[0] === "prefix" && global) {
    // Writable lib/node_modules and bin, the layout install.sh checks for.
    mkdirSync(path.join(prefix, "lib", "node_modules"), { recursive: true });
    mkdirSync(path.join(prefix, "bin"), { recursive: true });
    return result(`${prefix}\n`);
  }
  if ((argv[0] === "install" || argv[0] === "i") && global) {
    const pkg = argv.slice(1).find((arg) => !arg.startsWith("-") && arg !== prefix) || "";
    if (pkg.startsWith("@openviking/cli")) {
      // npm puts executables in {prefix} on Windows and {prefix}/bin elsewhere.
      const binDir = isWindows(spec.os) ? prefix : path.join(prefix, "bin");
      installFakeCli(binDir, "ov", { ...FAKES.ov(), os: spec.os });
      mkdirSync(path.join(prefix, isWindows(spec.os) ? "" : "lib", "node_modules", "@openviking", "cli"), { recursive: true });
    }
    return result(`added 1 package in 1s\n`);
  }
  if (argv[0] === "ci" || argv[0] === "install" || argv[0] === "i") {
    // The package's real dependencies when the caller has them, so an import
    // check of the installed extension can pass; an empty tree otherwise.
    const modules = process.env.OPENVIKING_FAKE_NPM_MODULES;
    const dest = path.join(process.cwd(), "node_modules");
    if (!existsSync(dest)) {
      if (modules && existsSync(modules)) symlinkSync(modules, dest, isWindows(spec.os) ? "junction" : "dir");
      else mkdirSync(dest, { recursive: true });
    }
    return result("added 0 packages in 1s\n");
  }
  return result();
}

function behave(spec, argv, shimDir) {
  switch (spec.behavior) {
    case "plugin-host": {
      const state = loadState(spec);
      const out = pluginHost(spec, argv, state);
      if (state.value.plugins) writeHostRecords(spec, state);
      return out;
    }
    case "dsh": return dsh(spec, argv, loadState(spec));
    case "npm": return npm(spec, argv, shimDir);
    case "ov":
      if (argv[0] === "--version" || argv[0] === "-V") return result(`${spec.version}\n`);
      return result();
    case "fail": return result(spec.stdout || "", spec.exit ?? 1, spec.stderr || "");
    case "simple":
    default:
      if (argv[0] === "--version" || argv[0] === "-v") return result(`${spec.version || "1.0.0"}\n`);
      if (argv[0] === "--help") return result(`Usage: ${spec.name} [options]\n`);
      return result(spec.stdout || "", spec.exit ?? 0, spec.stderr || "");
  }
}

/** Entry point of every shim: log the call, answer it, set the exit code. */
export async function runFakeCli(specFile) {
  const spec = JSON.parse(readFileSync(specFile, "utf8"));
  const argv = process.argv.slice(2);
  const log = process.env.OPENVIKING_FAKE_CLI_LOG;
  if (log) {
    mkdirSync(path.dirname(log), { recursive: true });
    appendFileSync(log, `${JSON.stringify({ cli: spec.name, argv, cwd: process.cwd() })}\n`);
  }
  const response = (spec.responses || []).find((r) => matches(r, argv));
  // The shim's own bin dir: `.fake/<name>.json` sits one level below it.
  const shimDir = path.dirname(path.dirname(specFile));
  const out = response
    ? result(response.stdout || "", response.exit ?? 0, response.stderr || "")
    : behave(spec, argv, shimDir);
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exitCode = out.exit;
}
