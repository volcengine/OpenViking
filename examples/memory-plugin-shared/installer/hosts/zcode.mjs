// ZCode reads hooks and MCP servers only from ~/.zcode/cli/config.json, so the rendered hooks.json and
// mcp.json are intermediate files folded into it (integration.json still records them).

import * as hostJsonConfig from "../../lib/install/host-json-config.mjs";
import { createConfigHost, restartNext, writeConfigs } from "./cursor.mjs";

/**
 * config.json without our hook groups and MCP server, or null when an absent, malformed or non-object config
 * must not be overwritten. The win32 `process` form carries no tag, so there `ownsHook` (the path marker) decides too.
 */
export function cleanZcodeConfig(text, { isWindows, ownsHook = hostJsonConfig.ownsHook }) {
  if (text === null || text === undefined) return null;
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null;
  const ours = (group) => JSON.stringify(group).includes("openviking-memory") || (isWindows && ownsHook(group));
  if (config.hooks?.events) {
    for (const [event, handlers] of Object.entries(config.hooks.events)) {
      config.hooks.events[event] = (Array.isArray(handlers) ? handlers : []).filter((group) => !ours(group));
      if (config.hooks.events[event].length === 0) delete config.hooks.events[event];
    }
    if (Object.keys(config.hooks.events).length === 0) delete config.hooks.events;
  }
  if (config.mcp?.servers?.openviking && JSON.stringify(config.mcp.servers.openviking).includes("openviking-memory")) {
    delete config.mcp.servers.openviking;
    if (Object.keys(config.mcp.servers).length === 0) delete config.mcp.servers;
    if (Object.keys(config.mcp).length === 0) delete config.mcp;
  }
  return `${JSON.stringify(config, null, 2)}\n`;
}

export default createConfigHost({
  ids: ["zcode"],
  kind: "zcode",
  sessionStart: { key: "SessionStart" },
  planPaths: (ctx, sel) => [sel.paths.config, sel.paths.hooks, sel.paths.mcp, ctx.paths.integration("zcode")],
  configFiles: (ctx, sel) => ({ hooks: sel.paths.config, mcp: sel.paths.config }),
  writeConfigs(ctx, sel, root) {
    ctx.mkdir(ctx.platform.path.dirname(sel.paths.config));
    writeConfigs(ctx, { kind: "zcode", clientId: "zcode", hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, root });
    try {
      // `os`: on win32 the rewrite retries a rename ZCode briefly blocks by holding config.json open.
      hostJsonConfig.mergeZcodeConfig({
        configPath: sel.paths.config, hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, os: ctx.platform.os,
      });
    } catch (error) {
      // A config.json to fix or close first is Not done for ZCode (createConfigHost).
      if (error instanceof hostJsonConfig.ConfigFileError) throw error;
      ctx.stderr(`${error?.message || String(error)}\n`);
      ctx.warn(ctx.t("Failed to merge ZCode config", "ZCode 配置合并失败"));
      throw Object.assign(new Error("ZCode config merge failed"), { reported: true });
    }
  },
  afterSkills(ctx, sel) {
    const { t } = ctx;
    ctx.info(`${t("ZCode hooks installed:", "ZCode hooks 已安装：")} ${sel.paths.config} (hooks.events)`);
    ctx.info(`${t("ZCode MCP installed:", "ZCode MCP 已安装：")} ${sel.paths.config} (mcp.servers)`);
    ctx.info(`${t("ZCode skills installed:", "ZCode skill 已安装：")} ${sel.paths.skills}`);
  },
  removeConfigs(ctx, sel) {
    // A failed write stops the uninstall before the runtime the entries point at is removed.
    const cleaned = cleanZcodeConfig(ctx.readText(sel.paths.config), { isWindows: ctx.platform.isWindows });
    if (cleaned !== null) ctx.writeText(sel.paths.config, cleaned, { mode: 0o644 });
    ctx.remove(sel.paths.hooks);
    ctx.remove(sel.paths.mcp);
  },
  removedMessage: (ctx) => ctx.t("Removed ZCode OpenViking hooks, MCP config and skills.", "已移除 ZCode OpenViking hooks、MCP 配置与 skill。"),
  next: (ctx) => restartNext(ctx, "ZCode"),
});
