import * as hostJsonConfig from "../../lib/install/host-json-config.mjs";
import { createConfigHost, restartNext, writeConfigs } from "./cursor.mjs";

/**
 * Where the old bash installer under Git Bash put the MCP entry on Windows ($HOME/.<id>/mcp.json), a file
 * TRAE there does not read; install and uninstall take our dead entry out. Null on macOS/Linux.
 */
export function legacyMcpPath(ctx, sel) {
  if (!ctx.platform.isWindows) return null;
  const legacy = ctx.platform.path.join(ctx.platform.home, `.${sel.id}`, "mcp.json");
  return ctx.platform.samePath(legacy, sel.paths.mcp) ? null : legacy;
}

function existingLegacyMcp(ctx, sel) {
  const legacy = legacyMcpPath(ctx, sel);
  return legacy && ctx.exists(legacy) ? legacy : null;
}

/** A legacy file that cannot be parsed is the user's to fix; it never stops the install or the uninstall. */
function removeLegacyMcp(ctx, sel) {
  const legacy = existingLegacyMcp(ctx, sel);
  if (!legacy) return;
  try {
    hostJsonConfig.removeHostJsonConfigs({ mcpPath: legacy, os: ctx.platform.os });
  } catch (error) {
    ctx.warn(error?.message || String(error));
  }
}

const productLabel = (sel) => (sel.id === "trae-cn" ? "TRAE CN" : "TRAE");

export default createConfigHost({
  ids: ["trae", "trae-cn"],
  kind: "trae",
  adoptSkills: true,
  sessionStart: { key: "SessionStart" },
  planPaths: (ctx, sel) => [
    sel.paths.hooks, sel.paths.mcp, ctx.paths.integration(sel.id),
    ...[existingLegacyMcp(ctx, sel)].filter(Boolean),
  ],
  configFiles: (ctx, sel) => ({ hooks: sel.paths.hooks, mcp: sel.paths.mcp, legacyMcp: existingLegacyMcp(ctx, sel) }),
  writeConfigs(ctx, sel, root) {
    writeConfigs(ctx, { kind: "trae", clientId: sel.id, hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, root });
    removeLegacyMcp(ctx, sel);
  },
  afterSkills(ctx, sel) {
    ctx.info(`${sel.id} hooks: ${sel.paths.hooks}`);
    ctx.info(`${sel.id} MCP: ${sel.paths.mcp}`);
    ctx.info(`${sel.id} skills: ${sel.paths.skills}`);
  },
  removeConfigs(ctx, sel) {
    hostJsonConfig.removeHostJsonConfigs({ hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, os: ctx.platform.os });
    removeLegacyMcp(ctx, sel);
  },
  removedMessage: (ctx, sel) => (sel.id === "trae-cn"
    ? ctx.t("Removed TRAE CN OpenViking hooks, MCP config and skills.", "已移除 TRAE CN OpenViking hooks、MCP 配置与 skill。")
    : ctx.t("Removed TRAE OpenViking hooks, MCP config and skills.", "已移除 TRAE OpenViking hooks、MCP 配置与 skill。")),
  next: (ctx, sel) => restartNext(ctx, productLabel(sel)),
});
