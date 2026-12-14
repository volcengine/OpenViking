/**
 * MiniMax Code (`mcode` / `@minimax-ai/code`).
 *
 * MiniMax Code is Claude Code compatible for the surfaces this plugin uses: the
 * same lifecycle event names, `hookSpecificOutput.additionalContext` on the
 * injecting events, and a Claude Code compatible transcript projection
 * (`*.compatible.jsonl`) on `transcript_path`.
 *
 * A hook handler is killed after 10 seconds (SessionEnd handlers share 3), so
 * every budget stays under that limit. Capture may detach. The offline-queue
 * replay is capped at two entries so a full queue cannot spend the whole
 * session-start budget.
 */

import { sanitizeCapturedText } from "../../lib/capture-utils.mjs";
import { denyHookSpecificOutput, noticeHookSpecificOutput, readToolEvent } from "../../lib/uri-guard.mjs";
import { decode } from "./decode.mjs";

const INJECTS = { "session-start": "SessionStart", "user-prompt-submit": "UserPromptSubmit" };

function promptText(raw) {
  if (typeof raw === "string") return sanitizeCapturedText(raw);
  if (!Array.isArray(raw)) return "";
  return sanitizeCapturedText(
    raw.map((part) => (typeof part === "string" ? part : part?.text || "")).filter(Boolean).join("\n"),
  );
}

/** @type {import("../../lib/flow/host.d.mts").Host} */
export default {
  id: "mcode",
  sessionPrefix: "mc-",
  events: {
    "session-start": "start",
    "user-prompt-submit": "prompt",
    stop: "turnEnd",
    "pre-compact": "compactSoon",
    "session-end": "end",
    "subagent-stop": "turnEnd",
  },
  budgets: {
    "session-start": 7_000,
    "user-prompt-submit": 7_000,
    stop: 7_000,
    "pre-compact": 7_000,
    "session-end": 2_000,
    "subagent-stop": 7_000,
  },
  canDetach: true,
  // SessionEnd shares a 3-second host budget across handlers; detach so the
  // request budget is not bound by that timeout.
  detachEvents: ["session-end"],
  facts: {
    replayLimit: 2,
  },
  read(event, payload) {
    const agent = event === "subagent-stop" ? String(payload.agent_id || "").trim() : "";
    const { source } = payload;
    return {
      ...(agent ? { child: agent } : {}),
      prompt: promptText(payload.prompt),
      transcript: String(
        (agent ? payload.agent_transcript_path : "")
          || payload.transcript_path
          || payload.transcriptPath
          || "",
      ).trim(),
      resumed: event === "session-start" && (source === "compact" || source === "resume") ? source : "",
      ...(event === "user-prompt-submit" && promptText(payload.prompt)
        ? { note: { prompt: promptText(payload.prompt) } }
        : {}),
    };
  },
  locate(path) {
    return path ? String(path) : null;
  },
  decode,
  tool(payload) {
    const { toolName, toolInput } = readToolEvent(payload);
    return { name: toolName, input: toolInput };
  },
  emit(event, output) {
    if (output.deny) return denyHookSpecificOutput(output.deny);
    if (output.notice) return noticeHookSpecificOutput(output.notice);
    const hookEventName = INJECTS[event];
    return hookEventName && output.context
      ? { hookSpecificOutput: { hookEventName, additionalContext: output.context } }
      : null;
  },
};
