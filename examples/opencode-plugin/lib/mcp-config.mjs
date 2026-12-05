import { resolve as resolvePath } from "node:path"

export const OPENCODE_MCP_NAME = "openviking"

export function createOpenVikingMcpConfig(pluginRoot) {
  return {
    type: "local",
    command: ["node", resolvePath(pluginRoot, "servers", "mcp-proxy.mjs")],
    enabled: true,
    timeout: 15000,
  }
}

export function injectOpenVikingMcpConfig(config, pluginRoot, enabled = true) {
  if (!config || typeof config !== "object") return false
  if (!enabled) return false
  config.mcp = config.mcp && typeof config.mcp === "object" ? config.mcp : {}
  const current = config.mcp[OPENCODE_MCP_NAME]
  if (current?.enabled === false) return false
  config.mcp[OPENCODE_MCP_NAME] = createOpenVikingMcpConfig(pluginRoot)
  return true
}

// The MCP tools register as `openviking_<tool>` (client name + tool name). A
// host whose opencode config sets a blanket `"*": "deny"` permission silently
// drops every one of them — the server connects, the tools list, and the
// model never sees one (the exact failure paleo works around for `paleo_*`;
// see paleo/packages/server/src/server/agent/providers/opencode/
// paleo-tool-permission.ts). Since the plugin registers the MCP server itself,
// it must grant its own tool namespace too: the rule is appended after any
// merged `"*"` entry so last-match-wins resolves in its favor. A host that
// wants the tools gone disables the plugin (or `mcp.openviking.enabled =
// false`, which also skips this grant via injectOpenVikingMcpConfig's guard).
export const OPENVIKING_TOOL_PERMISSION_KEY = "openviking_*"

export function injectOpenVikingToolPermission(config) {
  if (!config || typeof config !== "object") return false
  if (typeof config.permission === "string") {
    // Blanket shorthand ("allow" | "ask" | "deny") — expand to the equivalent
    // rule object so the namespaced grant can override it.
    config.permission = { "*": config.permission }
  }
  if (!config.permission || typeof config.permission !== "object") {
    config.permission = {}
  }
  // Re-insert so the grant is the LAST key — a pre-existing openviking_*
  // entry assigned in place would keep its old position and a later "*"
  // rule could win over it under last-match-wins.
  delete config.permission[OPENVIKING_TOOL_PERMISSION_KEY]
  config.permission[OPENVIKING_TOOL_PERMISSION_KEY] = "allow"
  return true
}
