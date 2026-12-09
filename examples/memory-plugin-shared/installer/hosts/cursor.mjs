// The steps every config-driven hook host shares (Cursor, TRAE, TRAE CN, ZCode, GitHub Copilot): they differ only
// in where the hook and MCP files live, the session-start event name and a few extras, which createConfigHost takes.

import * as hostJsonConfig from "../../lib/install/host-json-config.mjs";
import { runRegistration } from "../host-shell.mjs";
import { HOST_SKILLS, harness } from "../catalog.mjs";
import { BusyDirectoryError, WriteBeforeConfirmError } from "../context.mjs";
import { InstallerExit } from "../errors.mjs";
import { pluginId } from "./claude.mjs";
import { quitAndRerun } from "./opencode.mjs";
import { assembleAgentIntegration, installHostSkills, skillsPredateOwnership, uninstallHostSkills } from "../steps/agent-integration.mjs";
import { nodeCommand, uninstallCommand } from "../self-copy.mjs";

/** Seams a test may replace. */
export const deps = {
  assemble: assembleAgentIntegration,
  runRegistration,
  /** Where the renderer reads the host templates: the installed integration keeps its own. */
  templateRoot: (ctx, root) => root,
};

export { commandPath } from "../self-copy.mjs";

function doctorCommand(ctx, client) {
  return nodeCommand(ctx.platform, ctx.platform.path.join(ctx.paths.integration(client), "scripts", "ov-memory-doctor.mjs"));
}

function hostPlanPaths(skillsDir, paths, platform) {
  return [...paths, ...HOST_SKILLS.map((skill) => platform.path.join(skillsDir, skill))];
}

function integrationVersion(ctx, root, kind) {
  try {
    return ctx.readJson(ctx.platform.path.join(root, "hosts", kind, "openviking.integration.json")).version || null;
  } catch {
    return null;
  }
}

function rendererTarget(ctx) {
  return { os: ctx.platform.os, home: ctx.platform.home, ovHome: ctx.paths.ovHome };
}

export function writeConfigs(ctx, { kind, clientId, hooksPath, mcpPath, root }) {
  hostJsonConfig.writeHostJsonConfigs({
    kind, hooksPath, mcpPath, root, clientId,
    nodeBin: ctx.platform.nodeBin,
    sourceMode: ctx.state?.sourceMode || "",
    ...rendererTarget(ctx),
  });
}

/** def.adoptSkills replaces untracked skill copies from before ownership tracking. */
export function createConfigHost(def) {
  const client = (sel) => sel.id;
  const label = (sel) => sel.label || harness(sel.id)?.label || sel.id;
  const integration = (ctx, sel) => ctx.paths.integration(client(sel));
  // Per run: the hosts whose config files were left unchanged, which validation then does not hold against the run.
  const leftUnchanged = new WeakMap();

  /**
   * A failing step stops the run with exit 1, as the bash installer's set -e did; a config file the user must fix
   * or close first is Not done for this host, and the run goes on.
   */
  async function fatalOnError(ctx, sel, body, { uninstall = false } = {}) {
    try {
      return await body();
    } catch (error) {
      if (error instanceof hostJsonConfig.ConfigFileError) {
        ctx.notDone(configFileProblem(ctx, label(sel), error, { uninstall }));
        if (!leftUnchanged.has(ctx)) leftUnchanged.set(ctx, new Set());
        leftUnchanged.get(ctx).add(client(sel));
        return { status: "failed" };
      }
      // An InstallerExit (a bundle that failed its checksum) ends the run.
      if (error instanceof WriteBeforeConfirmError || error instanceof InstallerExit) throw error;
      // `reported`: the step already printed what went wrong.
      if (!error?.reported) ctx.stderr(`${error?.message || String(error)}\n`);
      return { status: "failed", fatal: true };
    }
  }

  function registrations(ctx, sel) {
    const root = integration(ctx, sel);
    return hostJsonConfig.renderRegistrations({
      kind: def.kind,
      clientId: client(sel),
      root,
      templateRoot: deps.templateRoot(ctx, root),
      nodeBin: ctx.platform.nodeBin,
      version: integrationVersion(ctx, root, def.kind),
      ...rendererTarget(ctx),
    });
  }

  function sessionStartRegistration(ctx, sel) {
    return registrations(ctx, sel).find((reg) => reg.role === "hook" && reg.event === def.sessionStart.key);
  }

  return {
    ids: def.ids,

    plan(ctx, sel) {
      ctx.plan({
        harness: sel.id,
        label: label(sel),
        paths: hostPlanPaths(sel.paths.skills, def.planPaths(ctx, sel), ctx.platform),
      });
    },

    async install(ctx, sel) {
      return fatalOnError(ctx, sel, async () => {
        const adopt = Boolean(def.adoptSkills) && skillsPredateOwnership(ctx, client(sel));
        await ctx.bundle.ensure();
        let root;
        try {
          root = await deps.assemble(ctx, { host: def.kind, destName: client(sel) });
        } catch (error) {
          // A running agent holds its integration directory (Windows): the old one stays, the other hosts go on.
          if (!(error instanceof BusyDirectoryError)) throw error;
          ctx.notDone(quitAndRerun(ctx, label(sel), error.dir));
          return { status: "failed" };
        }
        def.writeConfigs(ctx, sel, root);
        def.beforeSkills?.(ctx, sel, root);
        installHostSkills(ctx, client(sel), ctx.platform.path.join(root, "skills"), sel.paths.skills, { adopt });
        def.afterSkills?.(ctx, sel, root);
        return { status: "done" };
      });
    },

    async uninstall(ctx, sel) {
      return fatalOnError(ctx, sel, async () => {
        def.removeConfigs(ctx, sel);
        uninstallHostSkills(ctx, client(sel), sel.paths.skills);
        ctx.remove(integration(ctx, sel));
        ctx.info(def.removedMessage(ctx, sel));
        return { status: "done" };
      }, { uninstall: true });
    },

    async validate(ctx, sel) {
      const { path, isWindows } = ctx.platform;
      const id = client(sel);
      const root = integration(ctx, sel);
      if (leftUnchanged.get(ctx)?.has(id)) {
        const line = `${id}: ${ctx.t("not configured; see Not done", "未配置；见“未完成”")}`;
        ctx.warn(line);
        return { level: "warn", agentFatal: false, problems: [line] };
      }
      const problem = (message) => {
        const line = `${id}: ${message}`;
        ctx.warn(line);
        return { level: "fail", agentFatal: true, problems: [line] };
      };
      const required = [
        path.join(root, "scripts", "hook.mjs"),
        path.join(root, "scripts", "uri-guard.mjs"),
        path.join(root, "integration.json"),
        path.join(root, "lib", "agent-hook-runtime.mjs"),
        ...(def.extraFiles?.(ctx, sel) || []),
        ...HOST_SKILLS.map((skill) => path.join(sel.paths.skills, skill, "SKILL.md")),
      ];
      const { hooks, mcp } = def.configFiles(ctx, sel);
      const hooksText = safeRead(ctx, hooks);
      const mcpText = safeRead(ctx, mcp);
      // The Windows PowerShell literal carries no env prefix;
      // the path marker is how ownsHook and the doctor recognise it there.
      const marker = `agent-integrations/${id}/scripts/hook.mjs`;
      const owned = hooksText.includes("OPENVIKING_INTEGRATION_ID") || (isWindows && hooksText.includes(marker));
      const complete = required.every((file) => ctx.platform.probe.isFile(file))
        && hooksText.includes("scripts/hook.mjs") && hooksText.includes("scripts/uri-guard.mjs") && owned
        && mcpText.includes("mcp-proxy.mjs");
      if (!complete) {
        return problem(ctx.t("OpenViking hook or MCP config is incomplete", "OpenViking hook 或 MCP 配置不完整"));
      }
      for (const script of ["hook.mjs", "uri-guard.mjs"]) {
        const check = await ctx.runCli(ctx.platform.nodeBin, ["--check", path.join(root, "scripts", script)]);
        if (check.status !== 0) {
          const line = `${id}: ${(check.stderr || check.error?.message || "node --check failed").trim()}`;
          ctx.error(line);
          return { level: "fail", agentFatal: true, problems: [line] };
        }
      }
      const smoke = await deps.runRegistration(sessionStartRegistration(ctx, sel), {
        platform: ctx.platform,
        stdin: "{}",
        env: { OPENVIKING_MEMORY_ENABLED: "0" },
      });
      if (smoke.code !== 0) {
        return problem(ctx.t("installed Hook runtime failed its smoke test", "已安装的 Hook 运行时 smoke test 失败"));
      }
      ctx.info(`${id}: ${ctx.t("hooks, MCP and skills are configured", "hooks、MCP 与 skill 已配置")}`);
      return { level: "ok", agentFatal: false, problems: [] };
    },

    nextSteps(ctx, sel) {
      return {
        harness: sel.id,
        title: label(sel),
        next: def.next(ctx, sel),
        updates: ctx.t("re-run this installer", "重新运行本安装脚本"),
        verify: doctorCommand(ctx, client(sel)),
        uninstall: uninstallCommand(ctx, sel.id),
      };
    },

    registrations,
  };
}

/** What went wrong with a host's config file and what to do, for the Not done list. */
export function configFileProblem(ctx, label, error, { uninstall = false } = {}) {
  const { t } = ctx;
  const file = ctx.platform.shortPath(error.file);
  const again = uninstall ? t("run the uninstall again", "重新运行卸载") : t("run the installer again", "重新运行本安装脚本");
  if (error.reason === "invalid") {
    return t(
      `${label}: ${file} is not plain JSON (${error.detail}), so it was left unchanged. Fix or remove its comments or invalid JSON and ${again}.`,
      `${label}：${file} 不是标准 JSON（${error.detail}），因此未做修改。请修正或删除其中的注释或无效 JSON 后${again}。`,
    );
  }
  if (error.reason === "readonly") {
    return t(
      `${label}: ${file} is read-only, so it was left unchanged. Make it writable and ${again}.`,
      `${label}：${file} 是只读文件，因此未做修改。请取消只读后${again}。`,
    );
  }
  return t(
    `${label}: ${file} could not be written; it is read-only or open in another program. Close ${label} and ${again}.`,
    `${label}：无法写入 ${file}，它是只读的或正被其他程序打开。请关闭 ${label} 后${again}。`,
  );
}

function safeRead(ctx, file) {
  try {
    return (file && ctx.readText(file)) || "";
  } catch {
    return "";
  }
}

export function restartNext(ctx, label) {
  return ctx.t(`restart ${label}`, `重启 ${label}`);
}

const RULE_FILE = "openviking-memory.mdc";

/** Older Claude OpenViking plugin ids Cursor may import and run beside ours. Silent on any read or parse problem. */
export function cursorLegacyClaudePlugins(ctx) {
  const registry = ctx.platform.resolvePath(harness("claude").paths.installedPlugins);
  try {
    const text = registry && ctx.readText(registry);
    if (!text) return "";
    const parsed = JSON.parse(text);
    const current = pluginId(ctx.platform);
    return Object.keys(parsed.plugins || {}).filter((id) => /openviking/i.test(id) && id !== current).join(", ");
  } catch {
    return "";
  }
}

const rulePath = (ctx, sel) => ctx.platform.path.join(sel.paths.rules, RULE_FILE);

export default createConfigHost({
  ids: ["cursor"],
  kind: "cursor",
  adoptSkills: true,
  sessionStart: { key: "sessionStart" },
  planPaths: (ctx, sel) => [sel.paths.hooks, sel.paths.mcp, rulePath(ctx, sel), ctx.paths.integration("cursor")],
  configFiles: (ctx, sel) => ({ hooks: sel.paths.hooks, mcp: sel.paths.mcp }),
  writeConfigs(ctx, sel, root) {
    writeConfigs(ctx, { kind: "cursor", clientId: "cursor", hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, root });
  },
  beforeSkills(ctx, sel, root) {
    ctx.mkdir(sel.paths.rules);
    ctx.copyDir(ctx.platform.path.join(root, "hosts", "cursor", "rules", RULE_FILE), rulePath(ctx, sel));
  },
  afterSkills(ctx, sel) {
    const { t } = ctx;
    ctx.info(`${t("Cursor hooks installed:", "Cursor hooks 已安装：")} ${sel.paths.hooks}`);
    ctx.info(`${t("Cursor MCP installed:", "Cursor MCP 已安装：")} ${sel.paths.mcp}`);
    const dir = ctx.platform.shortPath(ctx.platform.path.dirname(sel.paths.hooks));
    ctx.info(t(`Cursor Rule and Skill installed under ${dir}.`, `Cursor Rule 与 Skill 已安装到 ${dir}。`));
    const legacy = cursorLegacyClaudePlugins(ctx);
    if (legacy) {
      ctx.warn(`${t("Cursor may also import these older Claude OpenViking plugins and run duplicate Hooks:", "Cursor 还可能导入以下旧版 Claude OpenViking 插件并重复执行 Hook：")} ${legacy}`);
      ctx.warn(t("Upgrade or remove those legacy plugin ids, then restart Cursor.", "请升级或移除这些旧插件 id，然后重启 Cursor。"));
    }
  },
  removeConfigs(ctx, sel) {
    // `os`: on win32 the rewrite retries a rename Cursor briefly blocks by holding the file open.
    hostJsonConfig.removeHostJsonConfigs({ hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, os: ctx.platform.os });
    ctx.remove(rulePath(ctx, sel));
  },
  extraFiles: (ctx, sel) => {
    const root = ctx.paths.integration("cursor");
    return [
      ctx.platform.path.join(root, "plugin.json"),
      ctx.platform.path.join(root, "lib", "uri-guard.mjs"),
      rulePath(ctx, sel),
    ];
  },
  removedMessage: (ctx) => ctx.t("Removed the Cursor OpenViking integration.", "已移除 Cursor OpenViking 集成。"),
  next: (ctx) => restartNext(ctx, "Cursor"),
});
