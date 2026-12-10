// MiniMax Code reads user hooks from $MINIMAX_DATA_DIR/hooks.json (default ~/.minimax/hooks.json) and MCP servers
// from $MINIMAX_DATA_DIR/mcp.json. It runs hooks only when the hooks file has "enabled": true.

import * as hostJsonConfig from "../../lib/install/host-json-config.mjs";
import { createConfigHost, writeConfigs } from "./cursor.mjs";

export default createConfigHost({
  ids: ["mcode"],
  kind: "mcode",
  sessionStart: { key: "SessionStart" },
  planPaths: (ctx, sel) => [sel.paths.hooks, sel.paths.mcp, ctx.paths.integration("mcode")],
  configFiles: (ctx, sel) => ({ hooks: sel.paths.hooks, mcp: sel.paths.mcp }),
  writeConfigs(ctx, sel, root) {
    writeConfigs(ctx, { kind: "mcode", clientId: "mcode", hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, root });
    ctx.editJson(sel.paths.hooks, (json) => ({ ...json, enabled: true }));
  },
  afterSkills(ctx, sel) {
    const { t } = ctx;
    ctx.info(`${t("MiniMax Code hooks installed:", "MiniMax Code hooks 已安装：")} ${sel.paths.hooks}`);
    ctx.info(`${t("MiniMax Code MCP installed:", "MiniMax Code MCP 已安装：")} ${sel.paths.mcp}`);
    ctx.info(`${t("MiniMax Code skills installed:", "MiniMax Code skill 已安装：")} ${sel.paths.skills}`);
  },
  removeConfigs(ctx, sel) {
    hostJsonConfig.removeHostJsonConfigs({ hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, os: ctx.platform.os });
    // Delete the hooks file only when no hooks are left in it.
    const hooks = ctx.readJson(sel.paths.hooks).hooks || {};
    if (Object.values(hooks).every((list) => !Array.isArray(list) || list.length === 0)) ctx.remove(sel.paths.hooks);
  },
  removedMessage: (ctx) => ctx.t("Removed MiniMax Code OpenViking hooks, MCP config and skills.", "已移除 MiniMax Code OpenViking hooks、MCP 配置与 skill。"),
  next: (ctx) => ctx.t("start a new MiniMax Code session", "新建一个 MiniMax Code 会话"),
});
