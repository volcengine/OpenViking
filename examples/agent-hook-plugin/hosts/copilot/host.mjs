/**
 * GitHub Copilot CLI reads camelCase hook events from `$COPILOT_HOME/hooks/*.json`
 * and hands each a camelCase payload; its answers are top-level keys, not
 * Claude Code's `hookSpecificOutput` (DESIGN.md §4–§5).
 */

import { join } from "node:path";

import { userHome } from "../../lib/home.mjs";
import { DEFAULT_TOOL_HINTS } from "../../lib/uri-guard.mjs";
import { decode } from "./decode.mjs";

// The model sees an MCP tool as `<server>-<tool>` (DESIGN.md §9), so the deny
// reason names `openviking-read(...)`.
const viaServer = (example) => String(example || "").replace(/^(\w+)\(/, "openviking-$1(");

// Copilot's file and shell tools by the shared hint they map to. A shell
// command still runs and gets a notice: preToolUse additionalContext reaches
// the model (DESIGN.md §5).
const toolHints = Object.fromEntries(
  Object.entries({
    view: "read", create: "write", edit: "edit", grep: "grep", glob: "glob", bash: "bash", powershell: "bash",
  }).map(([name, base]) => {
    const { tool, example } = DEFAULT_TOOL_HINTS[base];
    return [name, { tool, example: (uri, input) => viaServer(example(uri, input)) }];
  }),
);

const INJECTS = new Set(["sessionStart", "userPromptSubmitted"]);

/**
 * Write events that finish inside the hook on this OS. Copilot on Windows
 * cleans up each hook's process tree (changelog 1.0.115), and libuv's detached
 * spawn does not break away from a job
 * (https://github.com/libuv/libuv/blob/v1.x/src/win/process.c), so the worker
 * would die with the hook. The 25 s budgets fit under the hook's timeoutSec 30.
 */
export function copilotSyncEvents(platform) {
  return platform === "win32" ? ["agentStop", "preCompact", "sessionEnd"] : undefined;
}

/** @type {import("../../lib/flow/host.d.mts").Host} */
export default {
  id: "copilot",
  sessionPrefix: "cp-",
  // preToolUse runs scripts/uri-guard.mjs, not hook.mjs.
  events: {
    sessionStart: "start",
    userPromptSubmitted: "prompt",
    agentStop: "turnEnd",
    preCompact: "compactSoon",
    // Fires after every prompt under --acp, so each prompt commits there (DESIGN.md §3).
    sessionEnd: "end",
  },
  budgets: {
    sessionStart: 25_000,
    userPromptSubmitted: 17_000,
    agentStop: 25_000,
    preCompact: 25_000,
    sessionEnd: 25_000,
  },
  canDetach: true,
  syncEvents: copilotSyncEvents(process.platform),
  facts: {
    // MCP servers get COPILOT_AGENT_SESSION_ID, but one server outlives /clear
    // and /new, so the model names the session itself (DESIGN.md §12).
    historySession: "explicit",
    historyTool: "the OpenViking MCP tool session_history (openviking-session_history)",
    // /compact removes the sessionStart context message, and no sessionStart
    // follows it, so the profile waits for the next prompt (DESIGN.md §8).
    compactionDropsProfile: true,
    // --resume / --continue put the new sessionStart answer in place of the
    // earlier one, so the profile and the session-history note have to come
    // with it again (DESIGN.md §5).
    resumeDropsStart: true,
  },
  toolHints,
  read(event, payload) {
    // A subagent's hooks name the child as sessionId and the parent's file as
    // transcriptPath; its turns are skipped in the parent's file too.
    if (payload.agentId || payload.parentAgentId) return { skip: "subagent" };
    return {
      prompt: typeof payload.prompt === "string" ? payload.prompt.trim() : "",
      // sessionEnd carries no transcriptPath; locate finds the file by session id.
      transcript: String(payload.transcriptPath || payload.sessionId || "").trim(),
      resumed: event === "sessionStart" && payload.source === "resume" ? "resume" : "",
    };
  },
  // An observed layout, not a published path (DESIGN.md §8).
  locate(ref) {
    const value = String(ref || "");
    if (!value || value.includes("/") || value.includes("\\")) return value || null;
    return join(process.env.COPILOT_HOME || join(userHome(), ".copilot"), "session-state", value, "events.jsonl");
  },
  decode,
  tool(payload) {
    const name = String(payload.toolName || "");
    return name ? { name, input: payload.toolArgs ?? {} } : null;
  },
  // uri-guard.mjs calls emit with no event, so a deny must not depend on it.
  emit(event, output) {
    if (output.deny) return { permissionDecision: "deny", permissionDecisionReason: output.deny };
    if (output.notice) return { additionalContext: output.notice };
    return INJECTS.has(event) && output.context ? { additionalContext: output.context } : null;
  },
};
