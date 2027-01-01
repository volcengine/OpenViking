// pi auto-discovers the extension in ~/.pi/agent/extensions/openviking, so installing is copying the directory
// with its production dependencies; nothing is registered.

import { VERSION_FLOORS } from "../catalog.mjs";
import { versionAtLeast } from "./claude.mjs";
import {
  BusyDirectoryError,
  bundleDir,
  quitAndRerun,
  removeDir,
  rerunText,
  sharedSteps,
  validationResult,
  withoutDependencies,
  nodeCheck,
} from "./opencode.mjs";
import { nodeCommand } from "../self-copy.mjs";
import { planRemoval } from "../steps/uninstall.mjs";

const SHARED_FILES = ["credentials.mjs", "ov-http.mjs", "mcp-proxy-config.mjs"];
const NPM_CI = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
const BRIDGE_IMPORT = 'await import("./lib/mcp-bridge.mjs")';

/** pi prints the path it stored, which on Windows may use backslashes. */
export function listsExtensionPackage(listOutput) {
  return /extensions[\\/]openviking/u.test(String(listOutput || ""));
}

/** `~` on POSIX; a quoted full path on Windows, where PowerShell and cmd do not expand `~` for pi. */
export function piRemoveHint(platform, dest) {
  return platform.isWindows ? `pi remove "${dest}"` : `pi remove ${platform.shortPath(dest)}`;
}

/** Whether an older installer's "packages" entry is still in pi's settings. */
async function isListed(ctx) {
  return ctx.hasCli("pi") && listsExtensionPackage((await ctx.runCli("pi", ["list"], { readOnly: true })).stdout);
}

export function createPiHost({ syncSharedRuntime = sharedSteps.syncSharedRuntime, nodeVersion = process.versions.node } = {}) {
  return {
    ids: ["pi"],

    plan(ctx, sel) {
      if (!ctx.hasCli("pi")) return;
      ctx.plan({ harness: sel.id, label: sel.label, paths: [sel.paths.extension] });
    },

    async install(ctx, sel) {
      const { platform } = ctx;
      const p = platform.path;
      if (!ctx.hasCli("pi")) {
        ctx.notDone(ctx.t("pi CLI not found; skipping pi extension install.", "未找到 pi 命令，跳过 pi 扩展安装。"));
        return { status: "skipped" };
      }
      if (!ctx.hasCli("npm")) {
        ctx.error(ctx.t("pi: npm is required to install the MCP client", "pi：安装 MCP 客户端需要 npm"));
        return { status: "failed", fatal: true };
      }
      if (!versionAtLeast(nodeVersion, VERSION_FLOORS.piNode)) {
        ctx.error(ctx.t(`pi: Node.js ${VERSION_FLOORS.piNode} or newer is required`, `pi：需要 Node.js ${VERSION_FLOORS.piNode} 或更新版本`));
        // The Windows launcher accepts any Node 22, so an older 22.x reaches this step.
        if (platform.isWindows) {
          ctx.error(ctx.t(
            "Update Node.js (winget upgrade OpenJS.NodeJS.LTS, or https://nodejs.org) and run the installer again.",
            "请更新 Node.js（winget upgrade OpenJS.NodeJS.LTS，或访问 https://nodejs.org）后重新运行本安装脚本。",
          ));
        }
        return { status: "failed", fatal: true };
      }
      const root = await ctx.bundle.ensure();
      const pluginDir = bundleDir(ctx, root, "pi-coding-agent-extension");
      if (!pluginDir) {
        ctx.warn(ctx.t("pi extension sources not found; skipping.", "未找到 pi 扩展源码，跳过。"));
        return { status: "skipped" };
      }
      // A failed sync is ignored; the file check below catches what matters.
      try { await syncSharedRuntime(ctx); } catch {}
      if (SHARED_FILES.some((name) => !ctx.exists(p.join(pluginDir, "shared", name)))) {
        ctx.warn(ctx.t(
          "pi extension shared runtime is missing; run node examples/memory-plugin-shared/sync.mjs and retry.",
          "未找到 pi 扩展的共享运行时；请先运行 node examples/memory-plugin-shared/sync.mjs 再重试。",
        ));
        return { status: "skipped" };
      }

      const dest = sel.paths.extension;
      // Staged beside extensions/, not in it: pi loads every extensions/*/index.ts,
      // so a leftover from an interrupted run must not sit there.
      const agentDir = p.dirname(p.dirname(dest));
      const staged = p.join(agentDir, `.openviking-extension.${process.pid}.tmp`);
      ctx.remove(staged);
      ctx.copyDir(pluginDir, staged, { filter: withoutDependencies(platform) });
      const npm = await ctx.runCli("npm", NPM_CI, { cwd: staged, timeoutMs: 600_000, echo: true });
      const bridge = npm.status === 0
        ? await ctx.runCli(platform.execPath, ["--input-type=module", "-e", BRIDGE_IMPORT], { cwd: staged, echo: true })
        : null;
      if (!bridge || bridge.status !== 0) {
        ctx.error(ctx.t("pi: dependency installation failed; the existing extension was kept", "pi：依赖安装失败，已保留现有扩展"));
        ctx.remove(staged);
        return { status: "failed", fatal: true };
      }
      try {
        ctx.swapDir(staged, dest, { aside: p.join(agentDir, `.openviking-extension.${process.pid}.previous`) });
      } catch (error) {
        ctx.remove(staged);
        if (!(error instanceof BusyDirectoryError)) throw error;
        ctx.notDone(quitAndRerun(ctx, "pi", dest));
        return { status: "failed" };
      }
      // An older installer's "packages" entry for the same path would load the extension twice.
      // `pi remove` on a local path edits settings only.
      await ctx.runCli("pi", ["remove", dest]);
      ctx.info(`${ctx.t("pi extension installed (auto-discovered):", "pi 扩展已安装（自动发现）：")} ${dest}`);
      return { status: "done" };
    },

    async installed(ctx, sel) {
      return ctx.exists(sel.paths.extension) || await isListed(ctx);
    },

    async planUninstall(ctx, sel) {
      const dest = sel.paths.extension;
      planRemoval(ctx, sel, { deleted: [dest], commands: await isListed(ctx) ? [piRemoveHint(ctx.platform, dest)] : [] });
    },

    async uninstall(ctx, sel) {
      const p = ctx.platform.path;
      const dest = sel.paths.extension;
      try {
        removeDir(ctx, dest, { aside: p.join(p.dirname(p.dirname(dest)), `.openviking-extension.${process.pid}.removed`) });
      } catch (error) {
        if (!(error instanceof BusyDirectoryError)) throw error;
        return { status: "failed", manual: quitAndRerun(ctx, "pi", dest, { uninstall: true }) };
      }
      if (await isListed(ctx)) {
        const result = await ctx.runCli("pi", ["remove", dest], { echo: true });
        if (result.status !== 0) return { status: "failed", manual: piRemoveHint(ctx.platform, dest) };
      }
      ctx.info(ctx.t("Removed the pi OpenViking extension.", "已移除 pi OpenViking 扩展。"));
      return { status: "done" };
    },

    async validate(ctx, sel) {
      const p = ctx.platform.path;
      const dest = sel.paths.extension;
      const problems = [];
      const fail = (message) => { ctx.warn(message); problems.push(message); };
      if (ctx.exists(p.join(dest, "index.ts")) || ctx.exists(p.join(dest, "index.js"))) {
        ctx.info(`pi: openviking-memory ${ctx.t("extension files present (auto-discovered)", "扩展文件已存在（自动发现）")}`);
      } else {
        fail(`pi: openviking-memory ${ctx.t("extension files not found", "未找到扩展文件")}`);
      }
      if (await isListed(ctx)) {
        const remove = piRemoveHint(ctx.platform, dest);
        fail(`pi: openviking-memory ${ctx.t(
          `still registered as a package (duplicate load); run ${remove}`,
          `仍作为 package 注册（会重复加载）；请运行 ${remove}`,
        )}`);
      }
      for (const file of [p.join(dest, "shared", "recall-core.mjs"), p.join(dest, "shared", "mcp-proxy-config.mjs")]) {
        if (ctx.exists(file) && !await nodeCheck(ctx, file)) problems.push(`pi: node --check ${file}`);
      }
      const bridge = ctx.exists(dest)
        ? await ctx.runCli(ctx.platform.execPath, ["--input-type=module", "-e", BRIDGE_IMPORT], { cwd: dest, readOnly: true })
        : { status: 1 };
      if (bridge.status !== 0) problems.push(`pi: ${p.join(dest, "lib", "mcp-bridge.mjs")} failed to load`);
      return validationResult(problems, false);
    },

    nextSteps(ctx, sel) {
      if (!ctx.hasCli("pi")) return null;
      return {
        harness: sel.id,
        title: "pi",
        next: ctx.t("restart pi", "重启 pi"),
        updates: rerunText(ctx),
        verify: nodeCommand(ctx.platform, ctx.platform.path.join(sel.paths.extension, "scripts", "ov-memory-doctor.mjs")),
      };
    },
  };
}

export default createPiHost();
