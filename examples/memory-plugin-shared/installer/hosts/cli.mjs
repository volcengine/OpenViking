// npm on Windows: packages in `<prefix>\node_modules`, executables (`ov.cmd`) in `<prefix>` itself, default
// prefix %APPDATA%\npm.

import fs from "node:fs";

import { CLI_PACKAGE } from "../catalog.mjs";
import { planRemoval } from "../steps/uninstall.mjs";
import { rerunText } from "./opencode.mjs";

const NPM_FLAGS = ["--ignore-scripts", "--no-audit", "--no-fund"];

export function npmGlobalDirs(platform, prefix) {
  const p = platform.path;
  return platform.isWindows
    ? [p.join(prefix, "node_modules"), prefix]
    : [p.join(prefix, "lib", "node_modules"), p.join(prefix, "bin")];
}

function inside(platform, dir, parent) {
  if (!parent) return false;
  const rel = platform.path.relative(parent, dir);
  // win32 relative() compares case-insensitively and returns an absolute path across drives.
  return !platform.path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${platform.sep}`);
}

/**
 * Also true when the nearest existing parent is writable. On Windows fs.access(W_OK) reads only the read-only
 * attribute, not the ACL, so system-wide locations such as Program Files count as not writable and anything
 * in the user's profile as writable.
 */
export function dirWritable(platform, dir, access = fs.accessSync) {
  const p = platform.path;
  let current = dir;
  while (!platform.probe.exists(current)) {
    const parent = p.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  if (!platform.probe.isDirectory(current)) return false;
  if (platform.isWindows) {
    // nvm-windows puts a junction at C:\Program Files\nodejs that points
    // into the profile (%LOCALAPPDATA%\nvm\v<version>), so the target decides.
    const target = platform.probe.realpath(current) || current;
    if ([platform.home, platform.appData, platform.localAppData].some((root) => inside(platform, target, root))) return true;
    const system = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "SystemRoot"].map((name) => platform.getEnv(name));
    if (system.some((root) => inside(platform, target, root))) return false;
  }
  try {
    access(current, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The output even when npm exits non-zero, trailing newlines and `\r` removed. */
export function npmPrefixFrom(stdout) {
  return String(stdout || "").replace(/[\r\n]+$/u, "");
}

/** npm's global prefix, unless writing there needs elevation (a system Node.js); then the catalog fallback. */
export function chooseCliPrefix(platform, npmPrefix, fallback, access) {
  const prefix = npmPrefixFrom(npmPrefix);
  if (prefix && npmGlobalDirs(platform, prefix).every((dir) => dirWritable(platform, dir, access))) return prefix;
  return fallback;
}

/**
 * POSIX: whenever the prefix is ~/.local, even when that is npm's own. Windows: only when npm's own prefix was
 * passed over, so the usual %APPDATA%\npm install stays a plain `npm -g`.
 */
export function passesPrefix(platform, prefix, npmPrefix, fallback) {
  if (!prefix) return false;
  return platform.isWindows ? !platform.samePath(prefix, npmPrefixFrom(npmPrefix)) : prefix === fallback;
}

/** Windows prints the full path, quoted: neither cmd.exe nor Windows PowerShell expands `~` in an argument to npm. */
export function cliUninstallCommand(platform, prefix, withPrefix) {
  if (!withPrefix) return `npm uninstall -g ${CLI_PACKAGE}`;
  const shown = platform.isWindows ? `"${prefix}"` : platform.shortPath(prefix);
  return `npm uninstall -g --prefix ${shown} ${CLI_PACKAGE}`;
}

export function ovPath(platform, prefix) {
  return platform.path.join(platform.npmBinDir(prefix), platform.isWindows ? "ov.cmd" : "ov");
}

/** No win32-arm64 build of @openviking/cli is published. */
export function cliSupported(platform, spec) {
  const archs = spec.archs?.[platform.os];
  return !archs || archs.includes(platform.arch);
}

export function createCliHost({ access = fs.accessSync } = {}) {
  // Per-run facts: the prefix (also in ctx.state.cliPrefix), whether npm
  // gets it as --prefix, and whether ov now works.
  const runs = new WeakMap();
  const facts = (ctx) => {
    if (!runs.has(ctx)) runs.set(ctx, { prefix: null, passPrefix: false, installed: false, prepared: false });
    return runs.get(ctx);
  };
  const fallbackPrefix = (ctx, sel) => ctx.platform.resolvePath(sel.spec.paths.fallbackPrefix);

  /** Without npm this is the catalog fallback, the only place left to look for an uninstall. */
  const findPrefix = async (ctx, sel) => {
    const state = facts(ctx);
    const result = await ctx.runCli("npm", ["prefix", "-g"], { readOnly: true, timeoutMs: 60_000 });
    const fallback = fallbackPrefix(ctx, sel);
    state.prefix = chooseCliPrefix(ctx.platform, result.stdout, fallback, access);
    state.passPrefix = passesPrefix(ctx.platform, state.prefix, result.stdout, fallback);
    ctx.state.cliPrefix = state.prefix;
  };
  const packageDir = (ctx) => ctx.platform.path.join(npmGlobalDirs(ctx.platform, facts(ctx).prefix)[0], ...CLI_PACKAGE.split("/"));
  const uninstallText = (ctx) => cliUninstallCommand(ctx.platform, facts(ctx).prefix, facts(ctx).passPrefix);

  const host = {
    ids: ["cli"],

    async prepare(ctx, sel) {
      const state = facts(ctx);
      state.prepared = true;
      if (cliSupported(ctx.platform, sel.spec) && ctx.hasCli("npm")) await findPrefix(ctx, sel);
    },

    plan(ctx, sel) {
      const { prefix } = facts(ctx);
      if (!cliSupported(ctx.platform, sel.spec)) {
        ctx.plan({ harness: sel.id, label: ctx.t("CLI (ov): skipped, no Windows on Arm build yet", "CLI (ov)：暂无 Windows on Arm 版本，跳过") });
        return;
      }
      if (!prefix) {
        ctx.plan({ harness: sel.id, label: ctx.t("CLI (ov): skipped, npm not found", "CLI (ov)：未找到 npm，跳过") });
        return;
      }
      ctx.plan({ harness: sel.id, label: `npm install -g ${CLI_PACKAGE}@latest (${ctx.platform.shortPath(ovPath(ctx.platform, prefix))})` });
      if (!ctx.platform.probe.isFile(sel.paths.settings)) {
        ctx.plan({
          harness: sel.id,
          label: `${ctx.platform.shortPath(sel.paths.settings)} (${ctx.t("CLI display language: English", "CLI 显示语言：中文")})`,
        });
      }
    },

    async install(ctx, sel) {
      const { platform } = ctx;
      const state = facts(ctx);
      if (!cliSupported(platform, sel.spec)) {
        ctx.notDone(ctx.t(
          `The OpenViking CLI has no Windows on Arm build yet, so it was skipped; the agents use the same connection without it.`,
          `OpenViking CLI 暂无 Windows on Arm 版本，已跳过；各 Agent 不依赖它，照常使用同一份连接。`,
        ));
        return { status: "skipped" };
      }
      if (!state.prepared) await host.prepare(ctx, sel);
      const { prefix } = state;
      if (!prefix) {
        ctx.notDone(ctx.t(`npm not found; skipped the CLI. Install it later with: npm install -g ${CLI_PACKAGE}`,
          `未找到 npm，跳过 CLI。之后可以运行：npm install -g ${CLI_PACKAGE}`));
        return { status: "skipped" };
      }
      // The platform binary comes in as an optional dependency; the package's
      // own postinstall only prints a banner. npm's own prefix is not passed
      // back: npm masks anything UUID-like in what it prints, paths included.
      const args = ["install", "-g", `${CLI_PACKAGE}@latest`, ...NPM_FLAGS];
      if (state.passPrefix) args.push("--prefix", prefix);
      const npm = await ctx.runCli("npm", args, { timeoutMs: 600_000, echo: true });
      if (npm.status !== 0) {
        ctx.notDone(ctx.t(`npm could not install the CLI. Try again later with: npm install -g ${CLI_PACKAGE}`,
          `npm 安装 CLI 失败。之后可以重试：npm install -g ${CLI_PACKAGE}`));
        return { status: "skipped" };
      }
      const ov = ovPath(platform, prefix);
      // Until a display language is saved, ov asks for one, and without a
      // terminal it exits instead of running the command.
      if (!platform.probe.isFile(sel.paths.settings)) await ctx.runCli(ov, ["language", ctx.t("en", "zh-CN")]);
      const versionRun = await ctx.runCli(ov, ["--version"]);
      if (versionRun.status !== 0) {
        ctx.notDone(ctx.t(`The CLI was installed but ${ov} --version failed.`, `CLI 已安装，但 ${ov} --version 运行失败。`));
        return { status: "skipped" };
      }
      state.installed = true;
      ctx.info(`${ctx.t("CLI installed:", "CLI 已安装：")} ${ov} (${npmPrefixFrom(versionRun.stdout)})`);
      const binDir = platform.shortPath(platform.npmBinDir(prefix));
      const found = platform.which("ov");
      if (!found) {
        ctx.warn(ctx.t(`${binDir} is not on PATH; add it to run ov.`, `${binDir} 不在 PATH 中，加进去后才能直接运行 ov。`));
      } else if (!isSameOv(platform, found, ov)) {
        ctx.warn(ctx.t(
          `ov on PATH is ${found}, not the one just installed; move ${binDir} ahead in PATH or remove the other.`,
          `PATH 中的 ov 是 ${found}，不是刚装的这个；请把 ${binDir} 在 PATH 中前移，或删掉另一个。`,
        ));
      }
      return { status: "done" };
    },

    async installed(ctx, sel) {
      await findPrefix(ctx, sel);
      return ctx.platform.probe.exists(packageDir(ctx));
    },

    planUninstall(ctx, sel) {
      planRemoval(ctx, sel, { commands: [uninstallText(ctx)] });
    },

    // The display language stays with ovcli.conf: it is the user's setting, and an ov from pip or cargo reads it too.
    async uninstall(ctx, sel) {
      if (!(await host.installed(ctx, sel))) return { status: "skipped" };
      const { prefix, passPrefix } = facts(ctx);
      const args = ["uninstall", "-g", CLI_PACKAGE];
      if (passPrefix) args.push("--prefix", prefix);
      const npm = await ctx.runCli("npm", args, { timeoutMs: 600_000, echo: true });
      if (npm.status !== 0) return { status: "failed", manual: uninstallText(ctx) };
      ctx.info(ctx.t("Removed the CLI (ov).", "已移除 CLI (ov)。"));
      return { status: "done" };
    },

    async validate() {
      return { level: "ok", agentFatal: false, problems: [] };
    },

    nextSteps(ctx, sel) {
      const state = facts(ctx);
      if (!state.installed) return null;
      return {
        harness: sel.id,
        title: "CLI (ov)",
        next: ctx.t("run ov health, which uses the same credentials", "运行 ov health，它使用同一份凭据"),
        updates: rerunText(ctx),
        verify: null,
      };
    },
  };
  return host;
}

/** Whether the ov PATH finds is the one in `ov`'s directory (win32: ov.cmd or ov.exe there, compared as Windows does). */
function isSameOv(platform, found, ov) {
  if (!platform.isWindows) return found === ov;
  return platform.samePath(platform.path.dirname(found), platform.path.dirname(ov));
}

export default createCliHost();
