// MiniMax Code reads user hooks from $MINIMAX_DATA_DIR/hooks.json (default ~/.minimax/hooks.json) and MCP servers
// from $MINIMAX_DATA_DIR/mcp.json. It runs hooks only when the hooks file has "enabled": true.
// Both files are the user's: as with Cursor, the uninstall takes out only our entries. What the hooks file said
// before the first install (whether it existed, its top-level "enabled") is kept in integration.json as
// `hooksBefore`, so the uninstall can put "enabled" back, and delete the file only when the install created it.

import * as hostJsonConfig from "../../lib/install/host-json-config.mjs";
import { createConfigHost, writeConfigs } from "./cursor.mjs";

const RECORD_KEY = "hooksBefore";
// The keys an install writes into a hooks file it created.
const OWN_TOP_LEVEL_KEYS = ["version", "hooks", "enabled"];

const recordPath = (ctx) => ctx.platform.path.join(ctx.paths.integration("mcode"), "integration.json");

function readRecord(ctx) {
  try {
    return ctx.readJson(recordPath(ctx))[RECORD_KEY] || null;
  } catch {
    return null;
  }
}

/** `{exists}` plus `enabled` only when the file has that key. */
function snapshot(ctx, hooksPath) {
  if (!ctx.exists(hooksPath)) return { exists: false };
  const json = ctx.readJson(hooksPath);
  return "enabled" in json ? { exists: true, enabled: json.enabled } : { exists: true };
}

/** The parsed file, or null when it is absent or does not parse (then nothing in it is ours). */
function readIfParses(file) {
  try {
    return hostJsonConfig.readJson(file);
  } catch {
    return null;
  }
}

/** Whether the hooks or MCP file holds an OpenViking entry, by the same tests the shared remover uses. */
function holdsOurEntries(sel) {
  const hooks = readIfParses(sel.paths.hooks);
  const ownsAHook = Object.values(hooks?.hooks || {}).some((list) => Array.isArray(list) && list.some((item) => hostJsonConfig.ownsHook(item)));
  const server = readIfParses(sel.paths.mcp)?.mcpServers?.openviking;
  const text = server ? JSON.stringify(server) : "";
  return ownsAHook || (text.includes("agent-integrations") && text.includes("mcp-proxy.mjs"));
}

function hasForeignHooks(json) {
  return Object.values(json.hooks || {}).some((list) => Array.isArray(list) && list.some((item) => !hostJsonConfig.ownsHook(item)));
}

export default createConfigHost({
  ids: ["mcode"],
  kind: "mcode",
  sessionStart: { key: "SessionStart" },
  planPaths: (ctx, sel) => [sel.paths.hooks, sel.paths.mcp, ctx.paths.integration("mcode")],
  configFiles: (ctx, sel) => ({ hooks: sel.paths.hooks, mcp: sel.paths.mcp }),
  writeConfigs(ctx, sel, root) {
    const { t } = ctx;
    // A re-install keeps what the first install saw: by now "enabled" is ours.
    const before = readRecord(ctx) || snapshot(ctx, sel.paths.hooks);
    const current = ctx.exists(sel.paths.hooks) ? ctx.readJson(sel.paths.hooks) : {};
    if (current.enabled === false && hasForeignHooks(current)) {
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
    // with no record and none of our entries, neither file (nor its .bak) is touched. Our entries without a
    // record come from an install by an older build, and are removed as before.
    if (!before && !holdsOurEntries(sel)) return;
    hostJsonConfig.removeHostJsonConfigs({ hooksPath: sel.paths.hooks, mcpPath: sel.paths.mcp, os: ctx.platform.os });
    // Without a record the "enabled" value the install found is unknown, so it is left as it is.
    if (!before || !ctx.exists(sel.paths.hooks)) return;
    const json = ctx.readJson(sel.paths.hooks);
    if (!before.exists) {
      // The install created the file: it goes unless the user has put something of their own in it since.
      const empty = !json.hooks || !Object.keys(json.hooks).length;
      if (empty && Object.keys(json).every((key) => OWN_TOP_LEVEL_KEYS.includes(key))) ctx.remove(sel.paths.hooks);
      return;
    }
    // A value the user changed since the install stays.
    if (json.enabled !== true) return;
    if ("enabled" in before) json.enabled = before.enabled;
    else delete json.enabled;
    ctx.writeJson(sel.paths.hooks, json, { mode: 0o600 });
  },
  removedMessage: (ctx) => ctx.t("Removed MiniMax Code OpenViking hooks, MCP config and skills.", "已移除 MiniMax Code OpenViking hooks、MCP 配置与 skill。"),
  next: (ctx) => ctx.t("start a new MiniMax Code session", "新建一个 MiniMax Code 会话"),
});
