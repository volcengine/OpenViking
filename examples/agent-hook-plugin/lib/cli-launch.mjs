/**
 * Find and start an agent CLI (claude, codex, qodercli, npm, ...) without a
 * shell string.
 *
 * On Windows an npm-installed CLI is three files side by side: an
 * extensionless POSIX shim, `<name>.cmd` and `<name>.ps1`. Node cannot spawn
 * the first (EPERM/ENOENT) nor a `.cmd` without a shell
 * (https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows),
 * and a `.ps1` may be blocked by execution policy. So, per PATH entry and
 * then per known install location:
 *   1. `<name>.exe` (or `.com`) is started directly;
 *   2. a known npm package entry beside the directory (NPM_ENTRIES) is
 *      started with the current Node (`process.execPath`), no shell;
 *   3. a `<name>.cmd` npm shim is read and the package's JavaScript entry is
 *      started the same way;
 *   4. any other `<name>.cmd`/`.bat` runs as `cmd.exe /d /s /c "<file> <args>"`
 *      with each argument quoted for cmd;
 *   never a `.ps1`. Generalised from hosts/codex/codex-launch.mjs.
 *
 * On POSIX the name is started as is (or the absolute path the caller found).
 *
 * Platform, PATH and file checks are parameters so Linux tests can exercise
 * the win32 branch.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * Package entries an npm global install puts under `<prefix>\node_modules`,
 * for CLIs whose entry is known. Found even when the `.cmd` shim is missing or
 * unreadable. Codex's path is the one hosts/codex/codex-launch.mjs used.
 */
export const NPM_ENTRIES = Object.freeze({
  codex: "node_modules\\@openai\\codex\\bin\\codex.js",
});

function stripQuotes(value) {
  const entry = String(value || "").trim();
  return entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
}

function defaultReadText(file) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

/**
 * The JavaScript entry an npm cmd-shim starts, or null.
 *
 * cmd-shim writes `"%_prog%"  "%dp0%\node_modules\<pkg>\<bin>.js" %*`
 * (older releases and pnpm/yarn's @zkochan/cmd-shim `"%~dp0\..."`), after
 * the `IF EXIST "%dp0%\node.exe"` test they all write. Anything else (a
 * native binary behind the shim, a hand-written wrapper that sets its own
 * environment) yields null and is run through cmd.exe.
 */
export function npmShimEntry(cmdFile, { readText = defaultReadText } = {}) {
  const text = readText(cmdFile);
  if (!text || !/\bIF EXIST "%~?dp0%?\\node\.exe"/iu.test(text)) return null;
  const match = /"%~?dp0%?\\([^"%]+\.(?:c|m)?js)"/iu.exec(text);
  if (!match) return null;
  return path.win32.join(path.win32.dirname(cmdFile), match[1]);
}

// cmd.exe metacharacters, as cross-spawn's lib/util/escape.js lists them.
const CMD_META = /([()\][%!^"`<>&|;, *?])/gu;

/** Escape the program path of a cmd.exe command line: metacharacters only, no quotes (cross-spawn's escapeCommand). */
export function escapeCmdCommand(file) {
  return String(file).replace(CMD_META, "^$1");
}

/**
 * Quote one argument for a `cmd.exe /d /s /c "..."` command line: the
 * CommandLineToArgvW rules for the program cmd starts, then `^` before every
 * cmd metacharacter so cmd passes it through (cross-spawn's escapeArgument).
 * A `.cmd` file re-parses its arguments, so they are escaped twice.
 */
export function quoteCmdArg(value, { doubleEscape = true } = {}) {
  let arg = String(value);
  // CommandLineToArgvW: backslashes before a quote are doubled, the quote escaped.
  arg = arg.replace(/(\\*)"/gu, '$1$1\\"');
  arg = arg.replace(/(\\*)$/u, "$1$1");
  arg = `"${arg}"`;
  arg = arg.replace(CMD_META, "^$1");
  if (doubleEscape) arg = arg.replace(CMD_META, "^$1");
  return arg;
}

/**
 * Resolve how to start a CLI.
 *
 * @param {string} name command name (`codex`) or an absolute path
 * @param {object} [options]
 * @param {"win32"|"darwin"|"linux"} [options.platform]
 * @param {string} [options.pathValue] PATH
 * @param {string} [options.pathExt] PATHEXT
 * @param {string} [options.execPath] Node binary used for npm JS entries
 * @param {string} [options.comSpec] cmd.exe path
 * @param {string[]} [options.extraPaths] absolute files to try after PATH (known install locations), in order
 * @param {string|null} [options.npmEntry] package entry relative to a PATH directory; defaults to NPM_ENTRIES[name]
 * @param {(file: string) => boolean} [options.pathExists]
 * @param {(file: string) => string} [options.readText]
 * @returns {{kind: "exe"|"node-entry"|"cmd"|"posix"|"missing", command: string, argsPrefix: string[],
 *   file: string|null, windowsVerbatimArguments: boolean}}
 *   `kind: "missing"` keeps `command: name` so a caller that spawns anyway
 *   gets the normal ENOENT.
 */
export function resolveCliLaunch(name, {
  platform = process.platform,
  pathValue = process.env.PATH || process.env.Path || "",
  pathExt = process.env.PATHEXT || DEFAULT_PATHEXT,
  execPath = process.execPath,
  comSpec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe",
  extraPaths = [],
  npmEntry,
  pathExists = existsSync,
  readText = defaultReadText,
} = {}) {
  if (platform !== "win32") {
    return { kind: "posix", command: name, argsPrefix: [], file: null, windowsVerbatimArguments: false };
  }
  const win = path.win32;
  const exts = String(pathExt).split(";").map((ext) => ext.trim().toLowerCase()).filter(Boolean);
  const viaFile = (file) => {
    const ext = win.extname(file).toLowerCase();
    if (ext === ".exe" || ext === ".com") {
      return { kind: "exe", command: file, argsPrefix: [], file, windowsVerbatimArguments: false };
    }
    if (ext === ".cmd" || ext === ".bat") {
      const entry = npmShimEntry(file, { readText });
      if (entry && pathExists(entry)) {
        return { kind: "node-entry", command: execPath, argsPrefix: [entry], file, windowsVerbatimArguments: false };
      }
      return { kind: "cmd", command: comSpec, argsPrefix: ["/d", "/s", "/c"], file, windowsVerbatimArguments: true };
    }
    return null;
  };

  const nodeEntry = (entry) => ({ kind: "node-entry", command: execPath, argsPrefix: [entry], file: entry, windowsVerbatimArguments: false });
  const entryRel = npmEntry === undefined ? (Object.hasOwn(NPM_ENTRIES, name) ? NPM_ENTRIES[name] : null) : npmEntry;

  // Each candidate is a file to start, or `{ entry }`: a package entry for Node.
  const candidates = [];
  if (win.isAbsolute(name)) {
    candidates.push(win.extname(name) ? name : null, ...exts.map((ext) => name + ext));
  } else {
    const hasExt = win.extname(name) !== "";
    const withExt = (list) => list.filter((ext) => exts.includes(ext)).map((ext) => name + ext);
    for (const dir of String(pathValue).split(";").map(stripQuotes).filter(Boolean)) {
      // Executables before shims within one directory, the order cli-launch promises.
      if (hasExt) {
        candidates.push(win.join(dir, name));
        continue;
      }
      for (const file of withExt([".exe", ".com"])) candidates.push(win.join(dir, file));
      if (entryRel) candidates.push({ entry: win.join(dir, entryRel) });
      for (const file of withExt([".cmd", ".bat"])) candidates.push(win.join(dir, file));
    }
  }
  candidates.push(...extraPaths);

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate === "object") {
      if (pathExists(candidate.entry)) return nodeEntry(candidate.entry);
      continue;
    }
    if (win.extname(candidate).toLowerCase() === ".ps1" || !pathExists(candidate)) continue;
    const launch = viaFile(candidate);
    if (launch) return launch;
  }
  return { kind: "missing", command: name, argsPrefix: [], file: null, windowsVerbatimArguments: false };
}

/**
 * The argv and spawn options for a resolved launch.
 *
 * For `kind: "cmd"` the whole command line is one verbatim argument to
 * `cmd.exe /d /s /c`, quoted so `/s` strips only the outer pair.
 */
export function launchArgv(launch, args = []) {
  if (launch.kind === "cmd") {
    const line = [escapeCmdCommand(launch.file), ...args.map((arg) => quoteCmdArg(arg))].join(" ");
    return { command: launch.command, args: [...launch.argsPrefix, `"${line}"`], windowsVerbatimArguments: true };
  }
  return { command: launch.command, args: [...launch.argsPrefix, ...args], windowsVerbatimArguments: false };
}

/**
 * Start a CLI asynchronously. Returns the launch and the child, or the
 * synchronous spawn error; the child's own `error` event still needs a
 * handler (a missing command reports ENOENT there).
 */
export function spawnCli(name, args, options = {}, { resolve = resolveCliLaunch, resolveOptions, spawnImpl = spawn } = {}) {
  const launch = resolve(name, resolveOptions);
  const argv = launchArgv(launch, args);
  try {
    const child = spawnImpl(argv.command, argv.args, {
      windowsHide: true,
      ...options,
      windowsVerbatimArguments: argv.windowsVerbatimArguments,
      shell: false,
    });
    return { launch, argv, child, error: null };
  } catch (error) {
    return { launch, argv, child: null, error };
  }
}

/** Run a CLI to completion. Returns spawnSync's result plus the launch and argv. */
export function runCliSync(name, args, options = {}, { resolve = resolveCliLaunch, resolveOptions, spawnSyncImpl = spawnSync } = {}) {
  const launch = resolve(name, resolveOptions);
  const argv = launchArgv(launch, args);
  const result = spawnSyncImpl(argv.command, argv.args, {
    encoding: "utf8",
    windowsHide: true,
    ...options,
    windowsVerbatimArguments: argv.windowsVerbatimArguments,
    shell: false,
  });
  return { ...result, launch, argv };
}

/**
 * Whether a CLI can be started, without starting it. POSIX: an executable
 * file on PATH. win32: anything resolveCliLaunch can start.
 */
export function isCliAvailable(name, options = {}) {
  const { platform = process.platform, pathValue = process.env.PATH || "", isExecutable } = options;
  if (platform === "win32") return resolveCliLaunch(name, options).kind !== "missing";
  const canRun = isExecutable || ((file) => {
    try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
  });
  if (path.posix.isAbsolute(name)) return canRun(name);
  return String(pathValue).split(":").some((dir) => canRun(path.posix.join(dir || ".", name)));
}
