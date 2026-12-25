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
import { planRemoval } from "../steps/uninstall.mjs";
import { nodeCommand } from "../self-copy.mjs";
import { runRegistration } from "../host-shell.mjs";

const PLUGIN_ID = "openviking-memory";
const DROPPED_ROOT_FILES = ["README.md", "README_CN.md", "DESIGN.md", "plugin.json"];

export function kimiPluginRoot(platform, kimiHome) {
  return platform.path.join(kimiHome, "plugins", "managed", PLUGIN_ID);
}

const registryPath = (platform, kimiHome) => platform.path.join(kimiHome, "plugins", "installed.json");

/** "yes", "no", or "invalid" for an unreadable registry that names the plugin. A managed directory counts as installed. */
export function kimiInstallState(ctx, kimiHome) {
  if (ctx.exists(kimiPluginRoot(ctx.platform, kimiHome))) return "yes";
  const text = ctx.readText(registryPath(ctx.platform, kimiHome));
  if (text === null) return "no";
  try {
    const value = JSON.parse(text);
    return Array.isArray(value.plugins) && value.plugins.some((plugin) => plugin?.id === PLUGIN_ID) ? "yes" : "no";
  } catch {
    return text.includes(PLUGIN_ID) ? "invalid" : "no";
  }
}

function switchedOff(ctx, kimiHome) {
  try {
    const plugins = JSON.parse(ctx.readText(registryPath(ctx.platform, kimiHome)) || "{}").plugins || [];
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
  const isInstalled = (ctx, sel) => kimiInstallState(ctx, sel.paths.home) !== "no" || ctx.exists(ctx.paths.integration("kimicode"));

  return {
    ids: ["kimicode"],

    plan(ctx, sel) {
      ctx.plan({ harness: sel.id, label: sel.label, paths: [sel.paths.plugins, ctx.paths.integration("kimicode")] });
    },

    async install(ctx, sel) {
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

        // Kept outside the plugin for the validation and older uninstallers, swapped in whole so a failed install leaves the previous one.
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

    installed: async (ctx, sel) => isInstalled(ctx, sel),

    planUninstall(ctx, sel) {
      planRemoval(ctx, sel, {
        edited: [registryPath(ctx.platform, sel.paths.home)],
        deleted: [kimiPluginRoot(ctx.platform, sel.paths.home), ctx.paths.integration("kimicode")],
      });
    },

    async uninstall(ctx, sel) {
      if (!isInstalled(ctx, sel)) return { status: "skipped" };
      const kimiHome = sel.paths.home;
      const state = kimiInstallState(ctx, kimiHome);
      if (state === "invalid") {
        const file = ctx.platform.shortPath(registryPath(ctx.platform, kimiHome));
        return { status: "failed", manual: ctx.t(`${file} is not valid JSON; fix it and run the uninstall again.`, `${file} 不是有效的 JSON，请修复后重新运行卸载。`) };
      }
      if (state === "yes") {
        const result = await ctx.runNode(installLibFile("kimicode-plugin.mjs"), ["remove", kimiHome]);
        if (result.status !== 0) {
          if (isBusyOutput(ctx.platform, result.stderr)) {
            return { status: "failed", manual: quitAndRerun(ctx, "Kimi Code", kimiPluginRoot(ctx.platform, kimiHome), { uninstall: true }) };
          }
          ctx.stderr(result.stderr || "kimicode-plugin.mjs remove failed\n");
          return { status: "failed" };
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
      const doctor = ctx.platform.path.join(kimiPluginRoot(ctx.platform, sel.paths.home), "agent-integrations", "kimicode", "scripts", "ov-memory-doctor.mjs");
      return {
        harness: sel.id,
        title: "Kimi Code",
        next: ctx.t("start a new session (not /reload)", "新建会话（不要用 /reload）"),
        updates: rerunText(ctx),
        verify: nodeCommand(ctx.platform, doctor),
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
