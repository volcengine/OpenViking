/**
 * Qwen Code runs the hooks of an extension (`$QWEN_HOME/extensions/<name>/hooks/hooks.json`)
 * with Claude-Code-shaped events and snake_case payloads, and reads
 * `hookSpecificOutput` back: `additionalContext`, `permissionDecision` and
 * `updatedInput` (DESIGN.md §4–§5).
 */

import { DEFAULT_TOOL_HINTS, denyHookSpecificOutput, noticeHookSpecificOutput, readToolEvent } from "../../lib/uri-guard.mjs";
import { decode } from "./decode.mjs";

const HISTORY_TOOL = "mcp__openviking__session_history";

// Qwen's file and shell tools by the shared hint they map to. The guard sees
// the shared name, so run_shell_command gets the shell notice, not a deny.
const SHARED_NAME = {
  read_file: "read",
  write_file: "write",
  edit: "edit",
  glob: "glob",
  list_directory: "glob",
  grep_search: "grep",
  run_shell_command: "bash",
};

// The model sees an MCP tool as `mcp__<server>__<tool>` (DESIGN.md §9).
const viaServer = (example) => String(example || "").replace(/^(\w+)\(/, "mcp__openviking__$1(");

const toolHints = Object.fromEntries(
  [...new Set(Object.values(SHARED_NAME))].map((name) => {
    const { tool, example } = DEFAULT_TOOL_HINTS[name];
    return [name, { tool, example: (uri, input) => viaServer(example(uri, input)) }];
  }),
);

const INJECTS = new Set(["SessionStart", "UserPromptSubmit"]);

/** @type {import("../../lib/flow/host.d.mts").Host} */
export default {
  id: "qwen",
  sessionPrefix: "qw-",
  // PreToolUse runs scripts/uri-guard.mjs, which answers as hook.mjs would.
  events: {
    SessionStart: "start",
    UserPromptSubmit: "prompt",
    PreToolUse: "toolCall",
    Stop: "turnEnd",
    PreCompact: "compactSoon",
    // Interactive sessions only: `qwen -p` never fires it (DESIGN.md §3).
    SessionEnd: "end",
  },
  budgets: {
    SessionStart: 25_000,
    UserPromptSubmit: 17_000,
    Stop: 25_000,
    PreCompact: 25_000,
    SessionEnd: 25_000,
  },
  canDetach: true,
  // The turn in progress has had no Stop yet: it has to be on the server before
  // the model, right after an auto-compaction, looks it up.
  syncEvents: ["PreCompact"],
  facts: {
    // A resumed process builds its system instruction again and the
    // SessionStart(resume) answer is the only start context in it (DESIGN.md §8).
    resumeDropsStart: true,
    historyTool: `the OpenViking MCP tool session_history (${HISTORY_TOOL})`,
  },
  toolHints,
  read(event, payload) {
    // Inside a subagent the payload names the parent's session and transcript.
    if (payload.agent_id) return { skip: "subagent" };
    // `prompt` is what the model gets, with every @file's contents appended;
    // `submitted_prompt` is what the user typed (DESIGN.md §4).
    const typed = [payload.submitted_prompt, payload.prompt].find((value) => typeof value === "string" && value.trim());
    const { source } = payload;
    return {
      prompt: typed ? typed.trim() : "",
      transcript: String(payload.transcript_path || "").trim(),
      // SessionStart(compact) follows a compression that succeeded, and its
      // answer replaces the start context (DESIGN.md §8).
      resumed: event === "SessionStart" && (source === "resume" || source === "compact") ? source : "",
    };
  },
  decode,
  tool(payload) {
    const { toolName, toolInput } = readToolEvent(payload);
    const name = String(toolName || "");
    if (name === HISTORY_TOOL) return { history: toolInput };
    return { name: SHARED_NAME[name] || name, input: toolInput };
  },
  emit(event, output) {
    if (output.deny) return denyHookSpecificOutput(output.deny);
    if (output.notice) return noticeHookSpecificOutput(output.notice);
    // No permissionDecision, so Qwen's own approval still runs.
    if (output.input) return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: output.input } };
    return INJECTS.has(event) && output.context
      ? { hookSpecificOutput: { hookEventName: event, additionalContext: output.context } }
      : null;
  },
};
