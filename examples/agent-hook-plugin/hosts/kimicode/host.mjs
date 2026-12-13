import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { userHome } from "../../lib/home.mjs";
import { cleanKimicodeText, decode, hasProfile, HISTORY } from "./decode.mjs";

const GUARDED = new Set(["read", "glob", "grep"]);

const kimiCodeHome = () => process.env.KIMI_CODE_HOME || join(userHome(), ".kimi-code");

function wirePath(sessionId, home = kimiCodeHome()) {
  const indexPath = join(home, "session_index.jsonl");
  if (existsSync(indexPath)) {
    try {
      for (const line of readFileSync(indexPath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (row.sessionId !== sessionId || !row.sessionDir) continue;
        const candidate = join(row.sessionDir, "agents", "main", "wire.jsonl");
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // Fall back to the session directory scan.
    }
  }
  const sessionsRoot = join(home, "sessions");
  try {
    for (const cwdKey of readdirSync(sessionsRoot)) {
      const candidate = join(sessionsRoot, cwdKey, sessionId, "agents", "main", "wire.jsonl");
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

/** @type {import("../../lib/flow/host.d.mts").Host} */
export default {
  id: "kimicode",
  sessionPrefix: "kc-",
  events: {
    "session-start": "start",
    "user-prompt-submit": "prompt",
    "pre-tool-use": "toolCall",
    "post-tool-use": "toolResult",
    stop: "turnEnd",
    "pre-compact": "compactSoon",
    "session-end": "end",
    // Kimi fires Interrupt, not Stop, after a cancelled turn.
    interrupt: "end",
  },
  budgets: {
    "session-start": 25_000,
    "user-prompt-submit": 17_000,
    "post-tool-use": 2_000,
    stop: 25_000,
    "pre-compact": 25_000,
    "session-end": 25_000,
    interrupt: 2_000,
  },
  canDetach: true,
  syncEvents: ["interrupt", "post-tool-use"],
  facts: {
    profileAt: "start",
    retryEmptyStart: true,
    compactionDropsProfile: true,
    historySession: "default",
    // Kimi drops a hook entry that carries any key beyond event, matcher,
    // command and timeout, so the replay bound lives here, not in the manifest.
    replayLimit: 2,
  },
  read(event, payload) {
    const sessionId = String(payload.session_id || "").trim();
    if (event === "post-tool-use") {
      const id = payload.tool_call_id;
      const input = payload.tool_input;
      if (payload.tool_name !== HISTORY || !sessionId || typeof id !== "string" || !id.trim()
        || !input || typeof input !== "object" || Array.isArray(input)) return { skip: "missing_call" };
      return { note: { toolCallId: id, input } };
    }
    return {
      // `prompt` may be a string or an array of content parts.
      prompt: cleanKimicodeText(payload.prompt),
      transcript: event === "stop" && typeof payload.transcript_path === "string" && payload.transcript_path.trim()
        ? { sessionId, path: payload.transcript_path.trim() } : sessionId,
      resumed: event === "session-start" && payload.source === "resume" ? "resume" : "",
    };
  },
  locate(ref) {
    const sessionId = typeof ref === "string" ? ref : ref?.sessionId;
    if (!sessionId || /[/\\]/.test(sessionId) || sessionId === "." || sessionId === "..") return null;
    if (ref.path && isAbsolute(ref.path)) {
      try {
        const root = realpathSync(join(kimiCodeHome(), "sessions"));
        const path = realpathSync(ref.path);
        const local = relative(root, path);
        const parts = local.split(sep);
        if (!isAbsolute(local) && parts.length === 5 && parts[0] !== ".." && parts[1] === sessionId
          && parts.slice(2).join("/") === "agents/main/wire.jsonl" && statSync(path).isFile()) {
          accessSync(path, constants.R_OK);
          return path;
        }
      } catch {
        // A moved session may still be reachable through the index.
      }
    }
    return wirePath(sessionId);
  },
  decode,
  hasProfile,
  tool(payload) {
    const name = String(payload.tool_name || "");
    if (name === HISTORY && typeof payload.session_id === "string" && payload.session_id.trim()) return { history: payload.tool_input ?? {} };
    return GUARDED.has(name.toLowerCase()) ? { name, input: payload.tool_input || {} } : null;
  },
  emit(event, output) {
    if (output.deny) {
      return { hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: output.deny } };
    }
    if (output.input) return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: output.input } };
    const hookEventName = { "session-start": "SessionStart", "user-prompt-submit": "UserPromptSubmit" }[event];
    return hookEventName && output.context
      ? { hookSpecificOutput: { hookEventName, additionalContext: output.context } } : null;
  },
};
