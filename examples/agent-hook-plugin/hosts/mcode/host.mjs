/**
 * MiniMax Code (`mcode` / `@minimax-ai/code`), through the user hooks in
 * `$MINIMAX_DATA_DIR/hooks.json`. The contract below was observed on 0.8.9
 * (DESIGN.md).
 *
 * The payloads are snake_case and the answers Claude Code's
 * `hookSpecificOutput`. `transcript_path` names a Claude Code compatible
 * projection (`*.compatible.jsonl`) that already holds the whole turn, final
 * answer included, when Stop fires.
 *
 * Every write event runs inside the hook. The projection only reliably exists
 * while a hook runs: `mcode exec` deletes it as soon as the run ends, `/compact`
 * rewrites it about 220 ms after PreCompact returns, and SessionEnd's handlers
 * are the last to see it before it is deleted. A detached worker would read a
 * file that is gone or already rewritten. A handler is killed at its `timeout`
 * (hooks.json asks for 10 s; SessionEnd is cut at 3 s whatever it asks for),
 * so each event's requests share a budget that leaves the hook time to start
 * node, take the session lock and write its state (DESIGN.md §5).
 */

import {
  DEFAULT_TOOL_HINTS,
  denyHookSpecificOutput,
  noticeHookSpecificOutput,
  readToolEvent,
} from "../../lib/uri-guard.mjs";
import { decode } from "./decode.mjs";

// The model sees an MCP tool as `mcp__<server>__<tool>` (mcp__openviking__read,
// mcp__openviking__search, …), so the deny reason and the notice name
// `mcp__openviking__read(...)`.
const viaServer = (example) => String(example || "").replace(/^(\w+)\(/, "mcp__openviking__$1(");

// The tools the hooks.json matcher sends to the guard, by their lowercase names.
const toolHints = Object.fromEntries(
  ["read", "glob", "grep", "edit", "write", "bash"].map((name) => {
    const { tool, example } = DEFAULT_TOOL_HINTS[name];
    return [name, { tool, example: (uri, input) => viaServer(example(uri, input)) }];
  }),
);

const INJECTS = { "session-start": "SessionStart", "user-prompt-submit": "UserPromptSubmit" };

/** @type {import("../../lib/flow/host.d.mts").Host} */
export default {
  id: "mcode",
  sessionPrefix: "mc-",
  // PreToolUse runs scripts/uri-guard.mjs, not hook.mjs. SubagentStop is not
  // registered: it names a transcript that does not exist (DESIGN.md §6).
  events: {
    "session-start": "start",
    "user-prompt-submit": "prompt",
    stop: "turnEnd",
    "pre-compact": "compactSoon",
    "session-end": "end",
  },
  budgets: {
    "session-start": 7_000,
    "user-prompt-submit": 7_000,
    stop: 7_000,
    "pre-compact": 7_000,
    // SessionEnd handlers are killed at 3 s.
    "session-end": 2_000,
  },
  facts: {
    // An MCP tools/call carries no _meta, so the proxy cannot name the session.
    historySession: "explicit",
    // Hooks get an allowlisted environment, so OPENVIKING_PENDING_REPLAY_LIMIT
    // cannot raise this; two entries fit the session-start budget.
    replayLimit: 2,
    // After /compact the projection holds only the compaction summary.
    compactionDropsTranscript: true,
  },
  read(event, payload) {
    const source = payload.source;
    return {
      sessionId: String(payload.session_id || "").trim() || undefined,
      prompt: typeof payload.prompt === "string" ? payload.prompt.trim() : "",
      transcript: String(payload.transcript_path || "").trim(),
      // SessionStart fires again, before the next prompt, after /compact
      // ("compact") and after --continue / --session ("resume"). "startup"
      // and "clear" open a session.
      resumed: event === "session-start" && (source === "compact" || source === "resume") ? source : "",
    };
  },
  toolHints,
  decode,
  tool(payload) {
    const { toolName, toolInput } = readToolEvent(payload);
    return toolName ? { name: String(toolName), input: toolInput ?? {} } : null;
  },
  // uri-guard.mjs calls emit with no event, so a deny must not depend on it.
  emit(event, output) {
    if (output.deny) return denyHookSpecificOutput(output.deny);
    if (output.notice) return noticeHookSpecificOutput(output.notice);
    const hookEventName = INJECTS[event];
    return hookEventName && output.context
      ? { hookSpecificOutput: { hookEventName, additionalContext: output.context } }
      : null;
  },
};
