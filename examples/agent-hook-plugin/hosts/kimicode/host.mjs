import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { cleanKimicodeText, decode } from "./decode.mjs";

const GUARDED = new Set(["read", "glob", "grep"]);

// The plugin's MCP namespace: Kimi names a plugin's tool
// `mcp__plugin-<plugin>_<server>__<tool>`.
const SESSION_HISTORY = "mcp__plugin-openviking-memory_openviking__session_history";

// SessionStart and UserPromptSubmit both take context as `additionalContext`.
const INJECTS = { "session-start": "SessionStart", "user-prompt-submit": "UserPromptSubmit" };

const kimiCodeHome = () => process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");

function wirePath(sessionId, home = kimiCodeHome()) {
  const indexPath = join(home, "session_index.jsonl");
  if (existsSync(indexPath)) {
    try {
      for (const line of readFileSync(indexPath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (row.sessionId === sessionId && row.sessionDir) return join(row.sessionDir, "agents", "main", "wire.jsonl");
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
    // The URI guard and the session_history default share this pre-tool event.
    "pre-tool-use": "toolCall",
    stop: "turnEnd",
    "pre-compact": "compactSoon",
    "session-end": "end",
    // Kimi fires Interrupt, not Stop, after a cancelled turn.
    interrupt: "end",
  },
  budgets: {
    "session-start": 25_000,
    "user-prompt-submit": 17_000,
    stop: 25_000,
    "pre-compact": 25_000,
    "session-end": 25_000,
    interrupt: 2_000,
  },
  canDetach: true,
  syncEvents: ["interrupt"],
  facts: {
    // SessionStart's answer reaches the model as additionalContext.
    profileAt: "start",
    // A resume replaces the answer the session started with, profile included.
    resumeDropsStart: true,
    // A compaction drops the profile; PreCompact cannot answer the model, so
    // the next prompt sends it again.
    compactionDropsProfile: true,
    // PreToolUse fills session on a session_history call, and the context
    // points at the tool as one that needs no session from the model.
    historySession: "default",
    // Kimi drops a hook entry that carries any key beyond event, matcher,
    // command and timeout, so the replay bound lives here, not in the manifest.
    replayLimit: 2,
  },
  read(event, payload) {
    const sessionId = String(payload.session_id || "").trim();
    // Stop hands over the wire log it flushed before firing; an event without
    // that field names only the session. The session id stays the identity.
    const transcriptPath = typeof payload.transcript_path === "string" ? payload.transcript_path.trim() : "";
    return {
      // `prompt` may be a string or an array of content parts.
      prompt: cleanKimicodeText(payload.prompt),
      transcript: transcriptPath || sessionId,
      // The call a PreToolUse answer may complete; decode keys its note by this.
      toolCallId: typeof payload.tool_call_id === "string" ? payload.tool_call_id.trim() : "",
      resumed: event === "session-start" && payload.source === "resume" ? "resume" : "",
    };
  },
  locate(ref) {
    const value = String(ref || "").trim();
    if (!value) return null;
    // A path handed over by the host is the transcript; a bare session id is
    // looked up in Kimi's index.
    return isAbsolute(value) ? value : wirePath(value);
  },
  decode,
  tool(payload) {
    const name = String(payload.tool_name || "");
    if (name === SESSION_HISTORY) return { history: payload.tool_input || {} };
    return GUARDED.has(name.toLowerCase()) ? { name, input: payload.tool_input || {} } : null;
  },
  emit(event, output) {
    if (output.deny) {
      return { hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: output.deny } };
    }
    // The flow hands back the whole argument object; Kimi replaces the call's
    // input with it, so nothing else may be written here.
    if (output.input) {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: output.input } };
    }
    const hookEventName = INJECTS[event];
    return hookEventName && output.context
      ? { hookSpecificOutput: { hookEventName, additionalContext: output.context } }
      : null;
  },
};
