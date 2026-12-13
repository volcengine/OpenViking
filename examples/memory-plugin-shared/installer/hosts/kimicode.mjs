// Kimi runs each hook through cmd.exe on Windows (sh elsewhere) with the plugin root as cwd, so one manifest
// with `node ./agent-integrations/...` serves every OS without quoting.

import fs from "node:fs";

import {
  BusyDirectoryError,
  installLibFile,
  isBusyOutput,
  nodeCheck,
  quitAndRerun,
  rerunText,
  restoreAside,
  sharedSteps,
  validationResult,
} from "./opencode.mjs";
import { nodeCommand, uninstallCommand } from "../self-copy.mjs";
import { runRegistration } from "../host-shell.mjs";
import { VERSION_FLOORS } from "../catalog.mjs";
import { versionAtLeast } from "./claude.mjs";

const PLUGIN_ID = "openviking-memory";
const KIMI_CLI = "kimi";
const DROPPED_ROOT_FILES = ["README.md", "README_CN.md", "DESIGN.md", "plugin.json"];

/** "ok" when the first x.y.z in `output` reaches the floor, "old" when it is below, "unknown" when there is none. */
export function kimiVersionState(output) {
  const text = String(output ?? "");
  if (!/\d+\.\d+\.\d+/u.test(text)) return "unknown";
  return versionAtLeast(text, VERSION_FLOORS.kimicodeCli) ? "ok" : "old";
}

/** The first x.y.z in `text`, or "". */
export function kimiVersionIn(text) {
  return (/(\d+\.\d+\.\d+)/u.exec(String(text ?? "")) || [])[1] || "";
}

/**
 * Read-only, once per run: `{ state, version }`. "unknown" when the CLI is not on
 * PATH, cannot run, or prints no x.y.z, so the installer keeps working there.
 */
export async function kimiCliVersion(ctx) {
  if (ctx.state.kimicodeVersion) return ctx.state.kimicodeVersion;
  let probe = { state: "unknown", version: "" };
  if (ctx.hasCli(KIMI_CLI)) {
    const result = await ctx.runCli(KIMI_CLI, ["--version"], { readOnly: true, timeoutMs: 15_000 });
    if (result.status === 0) {
      const text = `${result.stdout || ""}\n${result.stderr || ""}`;
      probe = { state: kimiVersionState(text), version: kimiVersionIn(text) };
    }
  }
  ctx.state.kimicodeVersion = probe;
  return probe;
}

export function kimiPluginRoot(platform, kimiHome) {
  return platform.path.join(kimiHome, "plugins", "managed", PLUGIN_ID);
}

/** "yes", "no" or "invalid". A managed directory counts as installed even with an unreadable registry. */
export function kimiInstallState(ctx, kimiHome) {
  if (ctx.exists(kimiPluginRoot(ctx.platform, kimiHome))) return "yes";
  const text = ctx.readText(ctx.platform.path.join(kimiHome, "plugins", "installed.json"));
  if (text === null) return "no";
  try {
    const value = JSON.parse(text);
    return Array.isArray(value.plugins) && value.plugins.some((plugin) => plugin?.id === PLUGIN_ID) ? "yes" : "no";
  } catch {
    return "invalid";
  }
}

function switchedOff(ctx, kimiHome) {
  try {
    const plugins = JSON.parse(ctx.readText(ctx.platform.path.join(kimiHome, "plugins", "installed.json")) || "{}").plugins || [];
    return plugins.some((plugin) => plugin?.id === PLUGIN_ID && plugin.enabled === false);
  } catch {
    return false;
  }
}

export function kimiRegistrations(platform, manifest, pluginRoot) {
  const form = platform.isWindows ? "cmd" : "sh";
  const hooks = (manifest.hooks || []).map((hook) => ({
    host: "kimicode", client: "kimicode", role: "hook", event: hook.event,
    ...(hook.matcher ? { matcher: hook.matcher } : {}),
    form, command: hook.command, cwd: pluginRoot, timeoutMs: (hook.timeout || 30) * 1000,
  }));
  const mcp = Object.values(manifest.mcpServers || {}).map((server) => ({
    host: "kimicode", client: "kimicode", role: "mcp", event: "", form: "exec",
    command: server.command, args: server.args || [], env: server.env || {}, cwd: pluginRoot,
  }));
  return [...hooks, ...mcp];
}

export function createKimicodeHost(deps = sharedSteps) {
  const persistedDir = (ctx) => ctx.platform.path.join(ctx.paths.integration("kimicode"), "lib", "install");

  return {
    ids: ["kimicode"],

    async skipReason(ctx) {
      const { state, version } = await kimiCliVersion(ctx);
      if (state !== "old") return "";
      const floor = VERSION_FLOORS.kimicodeCli;
      return ctx.t(
        `Skipping Kimi Code: its CLI is ${version} but OpenViking's plugin needs Kimi Code ${floor} or newer. Upgrade Kimi Code and re-run this installer.`,
        `跳过 Kimi Code：当前 CLI 版本为 ${version}，OpenViking 插件需要 Kimi Code ${floor} 或更新版本。请升级 Kimi Code 后重新运行安装脚本。`,
      );
    },

    async plan(ctx, sel) {
      const { state, version } = await kimiCliVersion(ctx);
      const floor = VERSION_FLOORS.kimicodeCli;
      const note = state === "old"
        ? ctx.t(
          `Kimi Code CLI ${version} is older than ${floor}: this step will be skipped, upgrade Kimi Code and re-run the installer.`,
          `Kimi Code CLI ${version} 低于 ${floor}：将跳过此步骤，请升级 Kimi Code 后重新运行安装脚本。`,
        )
        : state === "unknown"
          ? ctx.t(
            `Kimi Code CLI version not detected; installing without the ${floor} minimum check.`,
            `未检测到 Kimi Code CLI 的版本；将跳过 ${floor} 最低版本检查继续安装。`,
          )
          : "";
      ctx.plan({
        harness: sel.id, label: sel.label,
        // A skipped step changes none of its paths, so only the reason is listed.
        paths: state === "old" ? [] : [sel.paths.plugins, ctx.paths.integration("kimicode")],
        ...(note ? { note } : {}),
      });
    },

    async install(ctx, sel) {
      // Before the bundle, the assembled runtime and ~/.kimi-code: an older CLI
      // is told to upgrade and nothing of the integration is written.
      const { state } = await kimiCliVersion(ctx);
      const floor = VERSION_FLOORS.kimicodeCli;
      if (state === "old") {
        ctx.state.kimicodeSkipped = true;
        ctx.notDone(await this.skipReason(ctx));
        return { status: "skipped" };
      }
      if (state === "unknown") {
        ctx.info(ctx.t(
          `Kimi Code CLI version not detected; installing without the ${floor} minimum check.`,
          `未检测到 Kimi Code CLI 的版本；将跳过 ${floor} 最低版本检查继续安装。`,
        ));
      }
      const p = ctx.platform.path;
      await ctx.bundle?.ensure();
      const bundle = p.join(ctx.paths.agentIntegrations, `kimicode-bundle.${process.pid}`);
      ctx.remove(bundle);
      ctx.mkdir(bundle);
      let aside = null;
      const persisted = persistedDir(ctx);
      try {
        const root = await deps.assembleAgentIntegration(ctx, { host: "kimicode", destName: "kimicode", bundleRoot: bundle });
        for (const name of DROPPED_ROOT_FILES) ctx.remove(p.join(root, name));
        const hostDir = p.join(root, "hosts", "kimicode");
        ctx.copyDir(p.join(hostDir, "kimi.plugin.json"), p.join(bundle, "kimi.plugin.json"));
        ctx.copyDir(p.join(root, "skills"), p.join(bundle, "skills"));
        ctx.remove(p.join(root, "skills"));
        for (const name of fs.readdirSync(hostDir)) {
          if (!name.endsWith(".mjs")) ctx.remove(p.join(hostDir, name));
        }

        // Kept outside the plugin for the uninstall, swapped in whole so a failed install leaves the previous one.
        const staged = `${persisted}.tmp.${process.pid}`;
        ctx.remove(staged);
        ctx.mkdir(staged);
        ctx.copyDir(installLibFile("kimicode-plugin.mjs"), p.join(staged, "kimicode-plugin.mjs"));
        aside = ctx.swapDir(staged, persisted, { keepAside: true });

        const result = await ctx.runNode(p.join(persisted, "kimicode-plugin.mjs"), ["install", sel.paths.home, bundle]);
        if (result.status !== 0) {
          restoreAside(ctx, aside, persisted);
          aside = null;
          if (isBusyOutput(ctx.platform, result.stderr)) {
            ctx.notDone(quitAndRerun(ctx, "Kimi Code", kimiPluginRoot(ctx.platform, sel.paths.home)));
            return { status: "failed" };
          }
          ctx.stderr(result.stderr || `${result.error?.message || "kimicode-plugin.mjs install failed"}\n`);
          return { status: "failed", fatal: true };
        }
      } catch (error) {
        if (aside) restoreAside(ctx, aside, persisted);
        aside = null;
        if (!(error instanceof BusyDirectoryError)) throw error;
        ctx.notDone(quitAndRerun(ctx, "Kimi Code", error.dir));
        return { status: "failed" };
      } finally {
        if (aside) ctx.remove(aside);
        ctx.remove(bundle);
      }
      ctx.info(`${ctx.t("Kimi Code native plugin installed:", "Kimi Code 原生插件已安装：")} ${PLUGIN_ID}`);
      return { status: "done" };
    },

    async uninstall(ctx, sel) {
      const kimiHome = sel.paths.home;
      const state = kimiInstallState(ctx, kimiHome);
      if (state === "invalid") {
        ctx.error(ctx.t("Kimi Code plugin registry is invalid; refusing to overwrite it.", "Kimi Code 插件注册表无效，拒绝覆盖。"));
        return { status: "failed", fatal: true };
      }
      if (state === "yes") {
        const helper = ctx.platform.path.join(persistedDir(ctx), "kimicode-plugin.mjs");
        if (!ctx.exists(helper)) {
          ctx.error(ctx.t("Kimi Code uninstall runtime is missing.", "Kimi Code 卸载运行时缺失。"));
          return { status: "failed", fatal: true };
        }
        const result = await ctx.runNode(helper, ["remove", kimiHome]);
        if (result.status !== 0) {
          // The helper stays so the uninstall can simply run again.
          if (isBusyOutput(ctx.platform, result.stderr)) {
            ctx.notDone(quitAndRerun(ctx, "Kimi Code", kimiPluginRoot(ctx.platform, kimiHome), { uninstall: true }));
            return { status: "failed" };
          }
          ctx.stderr(result.stderr || "kimicode-plugin.mjs remove failed\n");
          return { status: "failed", fatal: true };
        }
      }
      ctx.remove(ctx.paths.integration("kimicode"));
      ctx.info(ctx.t("Removed the native Kimi Code plugin.", "已移除 Kimi Code 原生插件。"));
      return { status: "done" };
    },

    async validate(ctx, sel) {
      const { platform } = ctx;
      const p = platform.path;
      const kimiHome = sel.paths.home;
      // A version-gated skip wrote nothing: that is the reported outcome, not an incomplete install.
      if (ctx.state.kimicodeSkipped) {
        ctx.info(`kimicode: ${ctx.t(
          `skipped, Kimi Code CLI is older than ${VERSION_FLOORS.kimicodeCli}`,
          `已跳过，Kimi Code CLI 版本低于 ${VERSION_FLOORS.kimicodeCli}`,
        )}`);
        return validationResult([], false);
      }
      const root = kimiPluginRoot(platform, kimiHome);
      const runtime = p.join(root, "agent-integrations", "kimicode");
      const helper = p.join(persistedDir(ctx), "kimicode-plugin.mjs");
      const files = [
        p.join(root, "kimi.plugin.json"),
        p.join(runtime, "scripts", "hook.mjs"),
        p.join(runtime, "scripts", "uri-guard.mjs"),
        p.join(runtime, "servers", "mcp-proxy.mjs"),
        p.join(root, "skills", "openviking-memory", "SKILL.md"),
        p.join(runtime, "lib", "agent-hook-runtime.mjs"),
      ];
      const problems = [];
      const verified = ctx.exists(helper)
        && (await ctx.runNode(helper, ["verify", kimiHome], { readOnly: true })).status === 0
        && files.every((file) => ctx.exists(file));
      if (!verified) {
        const message = `kimicode: ${ctx.t("native plugin installation is incomplete", "原生插件安装不完整")}`;
        ctx.warn(message);
        return validationResult([message], true);
      }
      let agentFatal = false;
      if (!await nodeCheck(ctx, p.join(runtime, "scripts", "hook.mjs"))) {
        problems.push(`kimicode: node --check ${p.join(runtime, "scripts", "hook.mjs")}`);
        agentFatal = true;
      }
      if (!await smoke(ctx, root, runtime)) {
        const message = `kimicode: ${ctx.t("installed Hook runtime failed its smoke test", "已安装的 Hook 运行时 smoke test 失败")}`;
        ctx.warn(message);
        problems.push(message);
        agentFatal = true;
      }
      ctx.info(`kimicode: ${ctx.t("native plugin installed (Hooks + MCP + skills)", "原生插件已安装（Hooks + MCP + skills）")}`);
      if (switchedOff(ctx, kimiHome)) {
        ctx.warn(`kimicode: ${ctx.t(
          "the plugin is switched off in Kimi Code and stays off; switch it on there to use it",
          "插件在 Kimi Code 中处于关闭状态，升级后仍保持关闭；需要在 Kimi Code 中打开才会生效",
        )}`);
      }
      return validationResult(problems, agentFatal);
    },

    nextSteps(ctx, sel) {
      if (ctx.state.kimicodeSkipped) return null;
      const doctor = ctx.platform.path.join(kimiPluginRoot(ctx.platform, sel.paths.home), "agent-integrations", "kimicode", "scripts", "ov-memory-doctor.mjs");
      return {
        harness: sel.id,
        title: "Kimi Code",
        next: ctx.t("start a new session (not /reload)", "新建会话（不要用 /reload）"),
        updates: rerunText(ctx),
        verify: nodeCommand(ctx.platform, doctor),
        uninstall: uninstallCommand(ctx, "kimicode"),
      };
    },

    registrations(ctx, sel) {
      const root = kimiPluginRoot(ctx.platform, sel.paths.home);
      const text = ctx.readText(ctx.platform.path.join(root, "kimi.plugin.json"));
      return text ? kimiRegistrations(ctx.platform, JSON.parse(text), root) : [];
    },
  };
}

/** Windows runs the manifest's command the way Kimi does (cmd.exe, cwd = plugin root), which also proves `node` is on PATH. */
async function smoke(ctx, root, runtime) {
  const env = { OPENVIKING_MEMORY_ENABLED: "0" };
  if (!ctx.platform.isWindows) {
    const result = await ctx.runCli(ctx.platform.execPath, [ctx.platform.path.join(runtime, "scripts", "hook.mjs"), "session-start", "kimicode"],
      { input: "{}", env: { HOME: ctx.platform.home, ...env }, readOnly: true });
    return result.status === 0;
  }
  const manifest = JSON.parse(ctx.readText(ctx.platform.path.join(root, "kimi.plugin.json")) || "{}");
  const sessionStart = kimiRegistrations(ctx.platform, manifest, root).find((reg) => reg.role === "hook" && reg.event === "SessionStart");
  if (!sessionStart) return false;
  const result = await runRegistration(sessionStart, { platform: ctx.platform, stdin: "{}", env });
  return result.code === 0;
}

export default createKimicodeHost();
