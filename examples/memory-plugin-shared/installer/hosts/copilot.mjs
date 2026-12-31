/**
 * The copilot CLI is never looked up on PATH: the AWS Copilot CLI has the same name.
 * Windows: hooks use the exec form, which Copilot spawns without a shell, so the integration ids travel in
 * `env` and ownership is found by the OPENVIKING_INTEGRATION_ID `env` key.
 */

import * as hostJsonConfig from "../../lib/install/host-json-config.mjs";
import { createConfigHost, writeConfigs } from "./cursor.mjs";

/** Other files in Copilot's hooks directory that mention OpenViking: Copilot loads every file there, so one would capture twice. */
export function otherOpenVikingHookFiles(ctx, hooksPath) {
  const { path } = ctx.platform;
  const dir = path.dirname(hooksPath);
  return ctx.platform.probe.readdir(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => path.join(dir, name))
    .filter((file) => !ctx.platform.samePath(file, hooksPath) && ctx.platform.probe.isFile(file))
    .filter((file) => {
      try {
        return /openviking/iu.test(ctx.readText(file) || "");
      } catch {
        return false;
      }
    });
}

export default createConfigHost({
  ids: ["copilot"],
  kind: "copilot",
  sessionStart: { key: "sessionStart" },
  planPaths: (ctx, sel) => [sel.paths.hooks, sel.paths.mcp, ctx.paths.integration("copilot")],
  configFiles: (ctx, sel) => ({ hooks: sel.paths.hooks, mcp: sel.paths.mcp }),
  writeConfigs(ctx, sel, root) {
    writeConfigs(ctx, { kind: "copilot", clientId: "copilot", hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, root });
  },
  afterSkills(ctx, sel) {
    const { t } = ctx;
    ctx.info(`${t("GitHub Copilot hooks installed:", "GitHub Copilot hooks 已安装：")} ${sel.paths.hooks}`);
    ctx.info(`${t("GitHub Copilot MCP installed:", "GitHub Copilot MCP 已安装：")} ${sel.paths.mcp}`);
    ctx.info(`${t("GitHub Copilot skills installed:", "GitHub Copilot skill 已安装：")} ${sel.paths.skills}`);
    for (const other of otherOpenVikingHookFiles(ctx, sel.paths.hooks)) {
      ctx.warn(`${t("Another OpenViking hook file is loaded by Copilot:", "Copilot 还会加载另一个 OpenViking hook 文件：")} ${other}. ${t("Remove it, or both run.", "请删除它，否则两者都会运行。")}`);
    }
  },
  removeConfigs(ctx, sel) {
    // `os`: on win32 the write retries while Copilot or an editor briefly holds the file.
    hostJsonConfig.removeHostJsonConfigs({ hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, os: ctx.platform.os });
    // The hooks file is ours: delete it unless hooks that are not ours are left in it.
    const left = ctx.readJson(sel.paths.hooks).hooks;
    if (!left || !Object.keys(left).length) ctx.remove(sel.paths.hooks);
  },
  removedMessage: (ctx) => ctx.t("Removed GitHub Copilot OpenViking hooks, MCP config and skills.", "已移除 GitHub Copilot OpenViking hooks、MCP 配置与 skill。"),
  next: (ctx) => ctx.t("start a new Copilot session", "新建一个 Copilot 会话"),
});
