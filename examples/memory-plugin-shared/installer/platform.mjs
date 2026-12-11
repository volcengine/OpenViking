/**
 * Nothing under installer/ reads process.platform, process.env or os.homedir() directly, so a Linux test can
 * hand a module a win32 platform and exercise the Windows branch.
 * Paths the installer opens use `platform.path`; paths written into a host's config go through
 * `platform.configPath()`, forward slashes on win32: every target host accepts them, and they survive JSON
 * escaping and the shells (cmd, PowerShell, Git Bash) a registration may pass through.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeFileAtomicSync } from "../../agent-hook-plugin/lib/atomic-write.mjs";

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
// Windows raises these while another process (an editor, the agent, antivirus) briefly holds a file.
const WIN32_BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export const realProbe = Object.freeze({
  exists: (file) => fs.existsSync(file),
  isFile: (file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  },
  isDirectory: (file) => {
    try { return fs.statSync(file).isDirectory(); } catch { return false; }
  },
  isExecutable: (file) => {
    try {
      if (!fs.statSync(file).isFile()) return false;
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch { return false; }
  },
  readdir: (dir) => {
    try { return fs.readdirSync(dir); } catch { return []; }
  },
  realpath: (file) => {
    try { return fs.realpathSync(file); } catch { return file; }
  },
  mtimeMs: (file) => {
    try { return fs.statSync(file).mtimeMs; } catch { return 0; }
  },
});

// fnm puts a per-shell link to the active Node here and removes it when that shell ends.
const FNM_MULTISHELL = /[\\/]fnm_multishells[\\/]/iu;

export function isTransientNodeLink(file) {
  return FNM_MULTISHELL.test(String(file || ""));
}

function stripQuotes(value) {
  const entry = String(value || "").trim();
  return entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
}

/** `home` defaults to USERPROFILE on win32 (never HOME there), HOME elsewhere. */
export function createPlatform({
  os: target = process.platform,
  env = process.env,
  home,
  arch = process.arch,
  execPath = process.execPath,
  tmpdir,
  probe = realProbe,
  spawnSync: spawnSyncImpl = spawnSync,
} = {}) {
  const isWindows = target === "win32";
  const flavour = isWindows ? path.win32 : path.posix;
  const environment = Object.freeze({ ...env });
  const getEnv = (name) => {
    if (!isWindows) return environment[name];
    // Windows environment names are case-insensitive.
    const hit = Object.keys(environment).find((key) => key.toUpperCase() === name.toUpperCase());
    return hit === undefined ? undefined : environment[hit];
  };
  const nonEmpty = (name) => {
    const value = getEnv(name);
    return value === undefined || value === "" ? undefined : value;
  };

  // As the hook runtime resolves it (agent-hook-plugin/lib/home.mjs).
  const userHome = home || nonEmpty(isWindows ? "USERPROFILE" : "HOME") || os.homedir();

  function expandHome(value) {
    const text = String(value ?? "");
    if (text === "~") return userHome;
    if (text.startsWith("~/") || (isWindows && text.startsWith("~\\"))) {
      return flavour.join(userHome, text.slice(2));
    }
    return text;
  }

  const appData = isWindows ? nonEmpty("APPDATA") || flavour.join(userHome, "AppData", "Roaming") : null;
  const localAppData = isWindows ? nonEmpty("LOCALAPPDATA") || flavour.join(userHome, "AppData", "Local") : null;
  const ovHome = nonEmpty("OPENVIKING_HOME") ? flavour.resolve(expandHome(getEnv("OPENVIKING_HOME"))) : flavour.join(userHome, ".openviking");

  const tokens = { home: userHome, ovHome, appData, localAppData };

  /** A leading `$NAME` is an env var (unset or empty → null); a token with no value on this OS makes it null. */
  function expandTemplate(template) {
    const text = String(template);
    const envMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)(\/.*)?$/u.exec(text);
    if (envMatch) {
      const value = nonEmpty(envMatch[1]);
      if (value === undefined) return null;
      const rest = (envMatch[2] || "").split("/").filter(Boolean);
      return flavour.normalize(flavour.join(expandHome(value), ...rest));
    }
    let missing = false;
    const replaced = text.replace(/\{(home|ovHome|appData|localAppData)\}/gu, (_, name) => {
      if (!tokens[name]) missing = true;
      return tokens[name] || "";
    });
    if (missing) return null;
    return flavour.normalize(replaced.split("/").join(flavour.sep) || flavour.sep);
  }

  function resolvePath(spec) {
    if (spec === null || spec === undefined) return null;
    if (Array.isArray(spec)) {
      for (const alternative of spec) {
        const value = resolvePath(alternative);
        if (value) return value;
      }
      return null;
    }
    if (typeof spec === "object") return resolvePath(spec[target] ?? spec.all);
    return expandTemplate(spec);
  }

  /** Every concrete path a list of templates names, expanding one `*` segment. */
  function expandLocations(spec) {
    const list = Array.isArray(spec) ? spec : typeof spec === "object" && spec ? [spec[target] ?? spec.all].flat() : [spec];
    const out = [];
    for (const template of list.filter(Boolean)) {
      const resolved = expandTemplate(template);
      if (!resolved) continue;
      const parts = resolved.split(flavour.sep);
      const star = parts.indexOf("*");
      if (star === -1) { out.push(resolved); continue; }
      const parent = parts.slice(0, star).join(flavour.sep) || flavour.sep;
      // Newest first. Codex app build directories are hashes, so the modification time decides.
      const mtime = (name) => probe.mtimeMs?.(flavour.join(parent, name)) || 0;
      const names = probe.readdir(parent)
        .sort((a, b) => mtime(b) - mtime(a) || b.localeCompare(a, undefined, { numeric: true }));
      for (const name of names) {
        out.push([...parts.slice(0, star), name, ...parts.slice(star + 1)].join(flavour.sep));
      }
    }
    return out;
  }

  const pathEntries = () => String(getEnv("PATH") ?? "").split(isWindows ? ";" : ":").map(stripQuotes).filter(Boolean);
  const pathExts = () => (nonEmpty("PATHEXT") || DEFAULT_PATHEXT).split(";").map((ext) => ext.trim().toLowerCase()).filter(Boolean);

  /**
   * win32: a name without an extension is tried with each PATHEXT extension, never bare (npm drops an
   * extensionless POSIX shim beside its `.cmd`) and never `.ps1` (the execution policy may block it).
   */
  function whichAll(name) {
    if (!name) return [];
    const entries = pathEntries();
    if (flavour.isAbsolute(name) || name.includes("/") || (isWindows && name.includes("\\"))) {
      const candidate = flavour.resolve(name);
      if (isWindows) {
        if (flavour.extname(candidate)) return probe.isFile(candidate) ? [candidate] : [];
        return pathExts().map((ext) => candidate + ext).filter((file) => probe.isFile(file));
      }
      return probe.isExecutable(candidate) ? [candidate] : [];
    }
    const out = [];
    for (const dir of entries) {
      if (isWindows) {
        const hasExt = flavour.extname(name) !== "";
        const names = hasExt ? [name] : pathExts().map((ext) => name + ext);
        for (const candidate of names) {
          if (candidate.toLowerCase().endsWith(".ps1")) continue;
          const file = flavour.join(dir, candidate);
          if (probe.isFile(file)) out.push(file);
        }
      } else {
        const file = flavour.join(dir, name);
        if (probe.isExecutable(file)) out.push(file);
      }
    }
    return out;
  }

  function which(name) {
    return whichAll(name)[0] || null;
  }

  function configPath(value) {
    return isWindows ? String(value).replace(/\\/gu, "/") : String(value);
  }

  function shortPath(value) {
    const text = String(value);
    const same = isWindows
      ? text.toLowerCase() === userHome.toLowerCase()
      : text === userHome;
    if (same) return "~";
    const prefix = userHome.replace(/[\\/]+$/u, "") + flavour.sep;
    const starts = isWindows ? text.toLowerCase().startsWith(prefix.toLowerCase()) : text.startsWith(prefix);
    return starts ? `~${flavour.sep}${text.slice(prefix.length)}` : text;
  }

  /** win32: case-insensitive, separators unified, the `\\?\` prefix Codex's canonicalize adds stripped. */
  function samePath(a, b) {
    if (!a || !b) return false;
    const norm = (p) => {
      let text = String(p);
      // \\?\UNC\srv\share (and \\.\UNC\) is \\srv\share; \\?\C:\ is C:\.
      if (isWindows) text = text.replace(/^\\\\[?.]\\UNC\\/iu, "\\\\").replace(/^\\\\\?\\/u, "").replace(/\//gu, "\\");
      text = flavour.normalize(text).replace(/[\\/]+$/u, "");
      return isWindows ? text.toLowerCase() : text;
    };
    return norm(a) === norm(b);
  }

  function npmBinDir(prefix) {
    // npm on Windows links executables into the prefix itself.
    return isWindows ? prefix : flavour.join(prefix, "bin");
  }

  // By full path: on Windows a bare name is looked up in the working directory before PATH.
  const system32 = () => flavour.join(nonEmpty("SystemRoot") || nonEmpty("windir") || "C:\\Windows", "System32");

  /**
   * win32: Windows' own tar.exe by full path, so a Git Bash tar on PATH is never picked. It reads arguments in
   * the ANSI code page (a Chinese user name becomes "??"), so it runs in `destDir` with the zip relative to it:
   * callers keep the zip and the directory side by side under ASCII names.
   */
  function extractZipCommand(zipFile, destDir) {
    if (isWindows) {
      return { command: flavour.join(system32(), "tar.exe"), args: ["-xf", flavour.relative(destDir, zipFile)], cwd: destDir };
    }
    return { command: "unzip", args: ["-q", zipFile, "-d", destDir] };
  }

  /**
   * The node on PATH, which stays valid when a package manager upgrades Node where execPath may not.
   * win32: only a node.exe (exec-form hosts cannot start a node.cmd shim without a shell). An fnm per-shell
   * link dies with its shell, so fnm's default alias (when the same binary) or the real binary replaces it.
   * The alias is preferred: it survives `fnm uninstall` of that version once the default moves on.
   */
  function resolveNodeBin() {
    if (!isWindows) return which("node") || execPath;
    const onPath = which("node");
    const candidate = onPath && flavour.extname(onPath).toLowerCase() === ".exe" ? onPath : execPath;
    if (!isTransientNodeLink(candidate)) return candidate;
    const real = probe.realpath(candidate);
    const alias = flavour.join(nonEmpty("FNM_DIR") || flavour.join(appData, "fnm"), "aliases", "default", "node.exe");
    if (probe.isFile(alias) && samePath(probe.realpath(alias), real)) return alias;
    return real;
  }

  function isTransientFsError(error) {
    return isWindows && WIN32_BUSY_CODES.has(error?.code);
  }

  return Object.freeze({
    os: target,
    isWindows,
    arch,
    env: environment,
    getEnv,
    path: flavour,
    sep: flavour.sep,
    home: userHome,
    ovHome,
    appData,
    localAppData,
    execPath,
    nodeBin: resolveNodeBin(),
    tmpdir: tmpdir || os.tmpdir(),
    probe,
    // For the few short read-only probes the engine runs itself (macOS locale).
    spawnSync: spawnSyncImpl,
    expandHome,
    expandTemplate,
    resolvePath,
    expandLocations,
    pathEntries,
    pathExts,
    which,
    whichAll,
    configPath,
    shortPath,
    samePath,
    npmBinDir,
    extractZipCommand,
    isTransientFsError,
  });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * On top of the hook runtime's atomic write: a symlinked file stays a link and the target gets the content;
 * POSIX: an existing file keeps its mode, `mode` (less the umask) replaces it, a new file gets 0644 less umask.
 */
export function writeFileAtomic(platform, file, data, { mode, fsImpl = fs } = {}) {
  let target = file;
  try { target = fsImpl.realpathSync(file); } catch {}
  let kept;
  if (mode === undefined && !platform.isWindows) {
    try { kept = fsImpl.statSync(target).mode & 0o777; } catch {}
  }
  fsImpl.mkdirSync(platform.path.dirname(target), { recursive: true });
  // No mode bits on win32: chmod there only toggles read-only.
  writeFileAtomicSync(target, data, { mode: platform.isWindows ? undefined : mode ?? kept ?? 0o644, platform: platform.os, fs: fsImpl });
  // The umask applies to a new file, not to the mode an existing one keeps.
  if (kept !== undefined) {
    try { fsImpl.chmodSync(target, kept); } catch {}
  }
}

/**
 * On Windows a walk of our own: Node 22's cpSync fails with ENOENT on non-ASCII paths there (a Chinese profile
 * folder); Node 24's does not. Links are copied as what they point at on Windows, where making one needs a privilege.
 */
export function copyTree(platform, src, dest, { filter = () => true, ...options } = {}) {
  if (!platform.isWindows) {
    fs.cpSync(src, dest, { recursive: true, ...options, filter });
    return;
  }
  const visit = (from, to) => {
    if (!filter(from)) return;
    const stat = fs.statSync(from);
    if (stat.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) visit(path.win32.join(from, name), path.win32.join(to, name));
    } else {
      fs.mkdirSync(path.win32.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
  };
  visit(src, dest);
}

/** Retries a transient win32 lock for about a second; `cleanup` runs once when it finally fails. */
export function retryTransient(platform, operation, cleanup = () => {}) {
  const deadline = Date.now() + 1000;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (!platform.isTransientFsError(error) || Date.now() >= deadline) {
        cleanup();
        throw error;
      }
      sleepSync(Math.min(50 * (attempt + 1), 200));
    }
  }
}
