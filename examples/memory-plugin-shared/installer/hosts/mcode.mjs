// MiniMax Code reads user hooks from $MINIMAX_DATA_DIR/hooks.json (default ~/.minimax/hooks.json) and MCP servers
// from $MINIMAX_DATA_DIR/mcp.json. It runs hooks only when the hooks file has "enabled": true.
// Both files are the user's: as with Cursor, the uninstall takes out only our entries and never deletes a file.
// The hooks file's top-level "enabled" before the first install is kept in integration.json as `hooksBefore`,
// so the uninstall can put it back.

import * as hostJsonConfig from "../../lib/install/host-json-config.mjs";
import { createConfigHost, writeConfigs } from "./cursor.mjs";

const RECORD_KEY = "hooksBefore";

const recordPath = (ctx) => ctx.platform.path.join(ctx.paths.integration("mcode"), "integration.json");

/** The parsed file, or null when it is absent or does not parse (then nothing in it is ours). */
function readIfParses(file) {
  try {
    return hostJsonConfig.readJson(file);
  } catch {
    return null;
  }
}

const readRecord = (ctx) => readIfParses(recordPath(ctx))?.[RECORD_KEY] || null;

const hookItems = (json) => Object.values(json?.hooks || {}).flatMap((list) => (Array.isArray(list) ? list : []));

/** Whether the hooks or MCP file holds an OpenViking entry, by the same tests the shared remover uses. */
function holdsOurEntries(sel) {
  const server = JSON.stringify(readIfParses(sel.paths.mcp)?.mcpServers?.openviking || "");
  return hookItems(readIfParses(sel.paths.hooks)).some((item) => hostJsonConfig.ownsHook(item))
    || (server.includes("agent-integrations") && server.includes("mcp-proxy.mjs"));
}

export default createConfigHost({
  ids: ["mcode"],
  kind: "mcode",
  sessionStart: { key: "SessionStart" },
  planPaths: (ctx, sel) => [sel.paths.hooks, sel.paths.mcp, ctx.paths.integration("mcode")],
  configFiles: (ctx, sel) => ({ hooks: sel.paths.hooks, mcp: sel.paths.mcp }),
  writeConfigs(ctx, sel, root) {
    const { t } = ctx;
    const current = ctx.exists(sel.paths.hooks) ? ctx.readJson(sel.paths.hooks) : {};
    // A re-install keeps what the first install saw: by now "enabled" is ours.
    const before = readRecord(ctx) || ("enabled" in current ? { enabled: current.enabled } : {});
    if (current.enabled === false && hookItems(current).some((item) => !hostJsonConfig.ownsHook(item))) {
      ctx.warn(t(
        `${sel.paths.hooks} has "enabled": false; OpenViking sets it to true, so the other hooks in that file run again. Uninstalling OpenViking sets it back.`,
        `${sel.paths.hooks} 中 "enabled" 为 false；OpenViking 会将其改为 true，该文件中的其他 hook 也会因此重新运行。卸载 OpenViking 时会改回原值。`,
      ));
    }
    writeConfigs(ctx, { kind: "mcode", clientId: "mcode", hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, root });
    ctx.editJson(sel.paths.hooks, (json) => ({ ...json, enabled: true }));
    ctx.editJson(recordPath(ctx), (json) => ({ ...json, [RECORD_KEY]: before }));
  },
  afterSkills(ctx, sel) {
    const { t } = ctx;
    ctx.info(`${t("MiniMax Code hooks installed:", "MiniMax Code hooks 已安装：")} ${sel.paths.hooks}`);
    ctx.info(`${t("MiniMax Code MCP installed:", "MiniMax Code MCP 已安装：")} ${sel.paths.mcp}`);
    ctx.info(`${t("MiniMax Code skills installed:", "MiniMax Code skill 已安装：")} ${sel.paths.skills}`);
  },
  removeConfigs(ctx, sel) {
    const before = readRecord(ctx);
    // `--uninstall --yes` selects every detected harness, so this also runs where OpenViking was never installed:
    // with no record and none of our entries, neither file (nor its .bak) is touched.
    if (!before && !holdsOurEntries(sel)) return;
    hostJsonConfig.removeHostJsonConfigs({ hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, os: ctx.platform.os });
    // Without a record the "enabled" value the install found is unknown, so it is left as it is.
    if (!before || !ctx.exists(sel.paths.hooks)) return;
    const json = ctx.readJson(sel.paths.hooks);
    // A user who turned the hooks off after the install keeps that.
    if (json.enabled !== true) return;
    if ("enabled" in before) json.enabled = before.enabled;
    else delete json.enabled;
    ctx.writeJson(sel.paths.hooks, json, { mode: 0o600 });
  },
  removedMessage: (ctx) => ctx.t("Removed MiniMax Code OpenViking hooks, MCP config and skills.", "已移除 MiniMax Code OpenViking hooks、MCP 配置与 skill。"),
  next: (ctx) => ctx.t("start a new MiniMax Code session", "新建一个 MiniMax Code 会话"),
});
