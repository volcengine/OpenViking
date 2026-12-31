/**
 * Plan mode is how "nothing is written before confirm" holds: until `ctx.confirm()`, every helper that would
 * change the machine throws WriteBeforeConfirmError, and a CLI may run only when the call is marked `readOnly`.
 * Host modules never check the mode themselves. File helpers write atomically, as UTF-8 without a BOM, and never
 * overwrite a JSON file they could not parse.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";

import { launchArgv, resolveCliLaunch } from "../../agent-hook-plugin/lib/cli-launch.mjs";
import { readJson as readJsonStrict } from "../lib/install/host-json-config.mjs";
import { copyTree, retryTransient, writeFileAtomic } from "./platform.mjs";

function nonInteractiveUi(t) {
  return Object.freeze({
    interactive: false,
    raw: false,
    t,
    printAsk: () => {},
    ask: async () => "",
    readLine: async () => "",
    menu: async (title, def) => def,
    checklist: async () => {},
    restore: () => {},
    color: () => "",
  });
}

export class WriteBeforeConfirmError extends Error {
  constructor(action, target) {
    super(`Refusing to ${action} ${target} before the plan is confirmed`);
    this.name = "WriteBeforeConfirmError";
    this.code = "OV_WRITE_BEFORE_CONFIRM";
  }
}

/** A Windows directory another process holds open (an agent that is running). */
export class BusyDirectoryError extends Error {
  constructor(dir, cause) {
    super(`${dir} is in use: ${cause?.message || cause}`);
    this.name = "BusyDirectoryError";
    this.code = "OV_BUSY_DIRECTORY";
    this.dir = dir;
    this.cause = cause;
  }
}

export function busyOr(platform, error, dir) {
  return platform.isTransientFsError(error) ? new BusyDirectoryError(dir, error) : error;
}

const COLORS = { info: "\u001b[0;32m", warn: "\u001b[1;33m", error: "\u001b[0;31m", ask: "\u001b[0;36m", bold: "\u001b[1m", reset: "\u001b[0m" };
const PREFIX = { info: "==>", warn: "!! ", error: "xx ", ask: "?? " };

function pad2(n) { return String(n).padStart(2, "0"); }

/** `YYYYmmdd-HHMMSS` in local time, as `date +%Y%m%d-%H%M%S` prints it. */
export function localStamp(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

export function createContext({
  platform,
  lang = "en",
  options = {},
  bundle = null,
  state = {},
  io = { stdout: process.stdout, stderr: process.stderr, color: Boolean(process.stdout.isTTY) },
  now = () => new Date(),
  fsImpl = fs,
  spawnImpl = spawn,
  knownLocations = () => [],
  ui = null,
} = {}) {
  if (!platform) throw new Error("createContext needs a platform");
  let confirmed = false;
  const records = { plan: [], notDone: [], nextSteps: [], calls: [] };
  const trace = Boolean(platform.getEnv("OPENVIKING_INSTALL_TRACE"));

  /**
   * win32: end a timed-out CLI with everything it started. kill() ends only the direct child, and a .cmd
   * wrapper's cmd.exe or an npm shim's node would leave the real CLI running and holding the pipes. The tree
   * is ended from its root, so the root must still be alive.
   */
  const killTree = (pid) => {
    const systemRoot = platform.getEnv("SystemRoot") || platform.getEnv("windir") || "C:\\Windows";
    const result = platform.spawnSync(platform.path.join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return result?.status === 0;
  };

  const guard = (action, target) => {
    if (!confirmed) throw new WriteBeforeConfirmError(action, target);
  };
  const t = (en, zh) => (lang === "zh" ? zh : en);

  function print(kind, message) {
    const stream = kind === "error" ? io.stderr : io.stdout;
    const color = io.color ? COLORS[kind] : "";
    const reset = io.color ? COLORS.reset : "";
    stream.write(`${color}${PREFIX[kind]}${reset} ${message}\n`);
  }

  function readText(file) {
    try {
      const text = fsImpl.readFileSync(file, "utf8");
      // A BOM some Windows editors add is not part of the content.
      return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  /** `.bak` ("plain"), `.bak.<epoch>` ("epoch") or `.bak.<YYYYmmdd-HHMMSS>` ("stamp"); null when there is no file. */
  function backup(file, { style = "plain" } = {}) {
    guard("back up", file);
    if (!fsImpl.existsSync(file)) return null;
    const date = now();
    const suffix = style === "epoch" ? `.bak.${Math.floor(date.getTime() / 1000)}`
      : style === "stamp" ? `.bak.${localStamp(date)}`
        : ".bak";
    const target = `${file}${suffix}`;
    fsImpl.copyFileSync(file, target);
    return target;
  }

  function writeText(file, text, { mode, backup: backupStyle = false } = {}) {
    guard("write", file);
    const previous = readText(file);
    if (previous === text) return false;
    if (previous !== null && backupStyle) backup(file, { style: backupStyle });
    writeFileAtomic(platform, file, text, { mode, fsImpl });
    return true;
  }

  const ctx = {
    platform,
    lang,
    options: Object.freeze({ ...options }),
    bundle,
    state,
    records,
    get confirmed() { return confirmed; },
    confirm() { confirmed = true; },

    t,
    /** Not interactive (--yes, no terminal): menus return their default and `ask` returns "". */
    ui: ui || nonInteractiveUi(t),
    get interactive() { return Boolean(ui?.interactive); },
    info: (message) => print("info", message),
    warn: (message) => print("warn", message),
    error: (message) => print("error", message),
    stdout: (text) => io.stdout.write(text),
    stderr: (text) => io.stderr.write(text),
    heading: (message) => io.stdout.write(`\n${io.color ? COLORS.bold : ""}${message}${io.color ? COLORS.reset : ""}\n`),

    /** {harness, label, paths?, commands?, note?}; harness null for a shared step. */
    plan(entry) { records.plan.push({ harness: null, paths: [], commands: [], ...entry }); },
    /** Warn now and list the message again under "Not done" at the end. */
    notDone(message) { print("warn", message); records.notDone.push(message); },
    nextStep(step) { records.nextSteps.push({ next: null, updates: null, verify: null, uninstall: null, ...step }); },

    paths: Object.freeze({
      home: platform.home,
      ovHome: platform.ovHome,
      ovcliConf: platform.getEnv("OPENVIKING_CLI_CONFIG_FILE") || platform.path.join(platform.ovHome, "ovcli.conf"),
      agentIntegrations: platform.path.join(platform.ovHome, "agent-integrations"),
      sharedRuntime: platform.path.join(platform.ovHome, "agent-integrations", "memory-plugin-shared"),
      bundleDir: platform.path.join(platform.ovHome, "memory-plugin-marketplace"),
      integration: (name) => platform.path.join(platform.ovHome, "agent-integrations", name),
    }),

    exists: (file) => fsImpl.existsSync(file),
    readText,
    /** {} when absent or empty; throws on malformed so a file that could not be parsed is never overwritten. */
    readJson: (file) => readJsonStrict(file),

    backup,
    writeText,
    writeJson(file, value, opts = {}) {
      return writeText(file, `${JSON.stringify(value, null, 2)}\n`, opts);
    },
    editJson(file, edit, opts = {}) {
      const current = readJsonStrict(file);
      const next = edit(current) ?? current;
      return ctx.writeJson(file, next, opts);
    },
    editText(file, edit, opts = {}) {
      return writeText(file, edit(readText(file)), opts);
    },
    mkdir(dir) { guard("create", dir); fsImpl.mkdirSync(dir, { recursive: true }); },
    rename(from, to) {
      guard("rename", from);
      retryTransient(platform, () => fsImpl.renameSync(from, to));
    },
    remove(target) {
      guard("remove", target);
      retryTransient(platform, () => fsImpl.rmSync(target, { recursive: true, force: true }));
    },
    copyDir(src, dest, { filter } = {}) {
      guard("copy into", dest);
      copyTree(platform, src, dest, { force: true, filter: filter || (() => true) });
    },
    /**
     * Put `staged` in place of `dest` (both on one volume).
     * The old tree is renamed to `aside` first instead of deleted: Windows refuses to rename a directory a
     * process holds, before anything changed, whereas a recursive delete would stop half way. A refusal past the
     * short retry is a BusyDirectoryError (win32 only). Hosts pass an `aside` outside their plugin discovery
     * directory, so a leftover is never loaded.
     */
    swapDir(staged, dest, { aside = `${dest}.previous.${process.pid}`, keepAside = false } = {}) {
      guard("replace", dest);
      fsImpl.rmSync(aside, { recursive: true, force: true });
      let moved = false;
      try {
        retryTransient(platform, () => fsImpl.renameSync(dest, aside));
        moved = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw busyOr(platform, error, dest);
      }
      try {
        fsImpl.mkdirSync(platform.path.dirname(dest), { recursive: true });
        retryTransient(platform, () => fsImpl.renameSync(staged, dest));
      } catch (error) {
        if (moved) fsImpl.renameSync(aside, dest);
        throw busyOr(platform, error, dest);
      }
      if (!moved) return null;
      if (keepAside) return aside;
      try { fsImpl.rmSync(aside, { recursive: true, force: true }); } catch {}
      return null;
    },

    resolveCli(name) {
      return resolveCliLaunch(name, {
        platform: platform.os,
        pathValue: platform.getEnv("PATH") || "",
        pathExt: platform.getEnv("PATHEXT") || undefined,
        execPath: platform.execPath,
        comSpec: platform.getEnv("ComSpec") || undefined,
        extraPaths: knownLocations(name),
        pathExists: (file) => platform.probe.exists(file),
      });
    },
    hasCli(name) {
      if (platform.isWindows) return ctx.resolveCli(name).kind !== "missing";
      return Boolean(platform.which(name)) || knownLocations(name).some((file) => platform.probe.isExecutable(file));
    },

    /**
     * No shell, no interpolated string: secrets go in `env` or `input`, never in `args`.
     * `echo` passes the child's output through as it arrives (npm install, claude plugin install).
     */
    runCli(name, args = [], { env, cwd, input, timeoutMs = 120_000, readOnly = false, echo = false } = {}) {
      if (!readOnly) guard("run", `${name} ${args.join(" ")}`);
      let launch = ctx.resolveCli(name);
      // POSIX: start a known install location when the name is not on PATH.
      if (launch.kind === "posix" && !platform.which(name)) {
        const known = knownLocations(name).find((file) => platform.probe.isExecutable(file));
        if (known) launch = { ...launch, command: known };
      }
      const argv = launchArgv(launch, args);
      const record = { name, argv: [name, ...args], launch: launch.kind, cwd: cwd || null, status: null };
      records.calls.push(record);
      if (trace) io.stderr.write(`${JSON.stringify({ trace: "cli", ...record })}\n`);
      return new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let child;
        const done = (status, error = null) => {
          if (settled) return;
          settled = true;
          record.status = status;
          resolve({ status, stdout, stderr, error, argv: record.argv, launch });
        };
        try {
          child = spawnImpl(argv.command, argv.args, {
            cwd,
            env: { ...platform.env, ...env },
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            windowsVerbatimArguments: argv.windowsVerbatimArguments,
            shell: false,
          });
        } catch (error) {
          done(null, error);
          return;
        }
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            if (!(platform.isWindows && child.pid && killTree(child.pid))) child.kill();
          } catch {}
        }, timeoutMs);
        // Decode as a stream: a CJK character split across two chunks stays whole.
        child.stdout?.setEncoding?.("utf8");
        child.stderr?.setEncoding?.("utf8");
        child.stdout?.on("data", (chunk) => {
          stdout += chunk;
          if (echo) io.stdout.write(chunk);
        });
        child.stderr?.on("data", (chunk) => {
          stderr += chunk;
          if (echo) io.stderr.write(chunk);
        });
        child.on("error", (error) => { clearTimeout(timer); done(null, error); });
        child.on("close", (code) => { clearTimeout(timer); done(code); });
        // A descendant taskkill missed may still hold the pipes, which would
        // keep 'close' from ever firing: after a timeout, 'exit' is enough.
        child.on("exit", (code) => {
          if (!timedOut) return;
          setTimeout(() => {
            child.stdout?.destroy?.();
            child.stderr?.destroy?.();
            done(code);
          }, 2000);
        });
        child.stdin?.on("error", () => {});
        child.stdin?.end(input ?? "");
      });
    },
    runNode(script, args = [], opts = {}) {
      return ctx.runCli(platform.execPath, [script, ...args], opts);
    },
  };
  return ctx;
}
