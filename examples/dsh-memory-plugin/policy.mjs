import { readdirSync } from "node:fs";

import { MCP_SERVER_NAME } from "./config.mjs";
import { OPENVIKING_PLUGIN_KIND, OPENVIKING_PLUGIN_SOURCE } from "./decode.mjs";
import { SKILLS_DIR } from "./skills.mjs";

const POLICY_RANK = Object.freeze({ normal: 0, "read-only": 1, off: 2 });

export const OV_MCP_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

const CORE_BUNDLED_SKILLS = [
  "openviking-memory",
  "openviking-skills",
  "openviking-rule-search",
  "ov-experience-memory",
  "ov-memory-doctor",
  "ov-cli",
];

// Known mutating MCP tool raw names (aligned with current and legacy servers).
const OV_WRITE_TOOLS = Object.freeze([
  "remember", "write", "edit", "rm", "mv", "cp", "mkdir", "forget",
  "add_resource", "add_skill", "link", "unlink", "commit",
  "batch_write", "set_tags", "batch_set_tags", "reindex", "privacy_upsert",
  "invoke_mcp_tool",
]);

const OV_KNOWN_READ_TOOLS = Object.freeze([
  "search", "find", "read", "list", "tree", "grep", "glob", "stat",
  "abstract", "overview", "session_history", "search_experience",
  "read_experience", "rule_search", "find_mcp_tools", "privacy_tree", "privacy_resolve",
]);

const WRITE_TOOL_SET = new Set(OV_WRITE_TOOLS);
const READ_ONLY_OVERRIDE_SET = new Set(["search"]);
const WRITE_NAME_RE = /^(?:add_|write|edit|delete|remove|forget|remember|update_|upsert|set_|batch_write|batch_set_|create_|invoke_|mv$|rm$|cp$|mkdir$|link$|unlink$|commit$|reindex$|privacy_upsert$)/i;

let cachedBundledSkills = null;
function bundledSkillSet() {
  if (cachedBundledSkills) return cachedBundledSkills;
  const names = new Set(CORE_BUNDLED_SKILLS);
  try {
    for (const entry of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) names.add(entry.name);
    }
  } catch { /* bundled skills dir may not be generated yet */ }
  cachedBundledSkills = names;
  return names;
}

export function normalizePolicy(value, fallback = "normal") {
  const raw = String(value ?? "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(POLICY_RANK, raw) ? raw : fallback;
}

export function strictestPolicy(...modes) {
  let best = "normal";
  let bestRank = 0;
  for (const mode of modes) {
    const normalized = normalizePolicy(mode, "");
    const rank = normalized ? POLICY_RANK[normalized] : 0;
    if (rank > bestRank) {
      best = normalized;
      bestRank = rank;
    }
  }
  return best;
}

export const isOvMcpTool = name => typeof name === "string" && name.startsWith(OV_MCP_PREFIX);

export function isOvWriteTool(name, toolDef) {
  if (!isOvMcpTool(name)) return false;
  const raw = name.slice(OV_MCP_PREFIX.length);
  // `search` stays allowed in read-only mode even when the server marks it
  // `readOnlyHint: false` for context-mode recall-ledger updates.
  if (READ_ONLY_OVERRIDE_SET.has(raw)) return false;
  const annotations = toolDef?.annotations ?? toolDef?.origin?.annotations;
  if (annotations && typeof annotations.readOnlyHint === "boolean") {
    return annotations.readOnlyHint === false;
  }
  return WRITE_TOOL_SET.has(raw) || WRITE_NAME_RE.test(raw);
}

export const isOvBundledSkill = name => typeof name === "string" && bundledSkillSet().has(name);

export function isOvInjectedMessage(message) {
  if (!message || message.role !== "user") return false;
  const source = message.source;
  if (source?.kind === OPENVIKING_PLUGIN_KIND || source?.plugin === OPENVIKING_PLUGIN_SOURCE) return true;
  if (source?.kind === "plugin") {
    return (Array.isArray(message.content) ? message.content : [])
      .some(block => typeof block?.text === "string" && block.text.includes("<openviking-context"));
  }
  return false;
}

export function collectDeniedOvTools(mode, availableTools = []) {
  if (mode === "normal") return [];
  const denied = new Set();
  for (const raw of OV_WRITE_TOOLS) denied.add(`${OV_MCP_PREFIX}${raw}`);
  if (mode === "off") {
    for (const raw of OV_KNOWN_READ_TOOLS) denied.add(`${OV_MCP_PREFIX}${raw}`);
    for (const tool of availableTools) if (tool?.name && isOvMcpTool(tool.name)) denied.add(tool.name);
  } else {
    for (const tool of availableTools) if (tool?.name && isOvWriteTool(tool.name, tool)) denied.add(tool.name);
  }
  return [...denied].sort();
}

const MAX_OVERRIDES = 1000;

/**
 * In-process per-session privacy policy store (`normal` | `read-only` | `off`).
 * External persistence should register a `registerPolicyResolver` callback;
 * `setSessionPolicy` keeps a bounded LRU map of runtime overrides that take
 * precedence over resolvers for that session while still honoring stricter
 * ancestor policies along `session.header.parentSession`.
 */
export function createSessionPolicyStore({ sessions, maxOverrides = MAX_OVERRIDES } = {}) {
  const overrides = new Map();
  const resolvers = new Set();
  const listeners = new Set();

  const notify = sessionId => {
    for (const listener of [...listeners]) {
      try { listener(sessionId); } catch { /* observers must not break hooks */ }
    }
  };

  const resolveSession = (sessionId, session) => (
    session && String(session.id) === String(sessionId) ? session : sessions?.get?.(sessionId)
  );

  function getOwnPolicy(sessionId, session) {
    const id = String(sessionId ?? "").trim();
    if (!id) return "normal";
    if (overrides.has(id)) return overrides.get(id);
    const resolved = resolveSession(id, session);
    let mode = "normal";
    for (const resolver of resolvers) {
      try { mode = strictestPolicy(mode, resolver(id, resolved)); } catch { /* ignore */ }
    }
    return mode;
  }

  function getSessionPolicy(sessionId, session) {
    const id = String(sessionId ?? "").trim();
    if (!id) return "normal";
    let effective = getOwnPolicy(id, session);
    const visited = new Set([id]);
    let current = resolveSession(id, session);
    for (let depth = 0; current?.header?.parentSession != null && depth < 16; depth += 1) {
      const parentId = String(current.header.parentSession).trim();
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      const parent = resolveSession(parentId);
      effective = strictestPolicy(effective, getOwnPolicy(parentId, parent));
      if (effective === "off") break;
      current = parent;
    }
    return effective;
  }

  return {
    getOwnPolicy,
    getSessionPolicy,
    setSessionPolicy(sessionId, mode) {
      const id = String(sessionId ?? "").trim();
      if (!id) return "normal";
      const normalized = normalizePolicy(mode);
      // Refresh insertion order for bounded LRU eviction.
      if (overrides.has(id)) overrides.delete(id);
      overrides.set(id, normalized);
      while (overrides.size > maxOverrides) {
        const oldest = overrides.keys().next().value;
        if (oldest === undefined) break;
        overrides.delete(oldest);
      }
      notify(id);
      return normalized;
    },
    clearSessionPolicy(sessionId) {
      const id = String(sessionId ?? "").trim();
      if (id && overrides.delete(id)) notify(id);
    },
    registerPolicyResolver(resolver) {
      if (typeof resolver !== "function") return () => {};
      resolvers.add(resolver);
      notify(null);
      return () => { if (resolvers.delete(resolver)) notify(null); };
    },
    onChange(listener) {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => Object.fromEntries(overrides.entries()),
  };
}
