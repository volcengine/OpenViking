import { addAgentMessages, commitAgentSession } from "../../memory-plugin-shared/lib/agent-hook-runtime.mjs";
import { preToolUseOutput } from "../../memory-plugin-shared/lib/uri-guard.mjs";
import {
  applyIncrementalCaptureResult,
  buildIncrementalCapturePlan,
  shouldCommitCapture,
} from "./incremental-turn-capture.mjs";
import { buildCodebuddyTurns, cleanCodebuddyText } from "./codebuddy-turns.mjs";

export { shouldCommitCapture as shouldCommitCodebuddyCapture };

export const codebuddy = {
  prefix: "cb-",
  tracksPendingPrompt: true,
  capturesOnlyWhenEnabled: true,
  detachesCapture: true,
  terminalCaptureEvents: ["pre-compact", "session-end"],
  profileStage: "session-start",
  requestBudgets: {
    "session-start": 25_000,
    "user-prompt-submit": 17_000,
    stop: 25_000,
    "pre-compact": 25_000,
    "session-end": 25_000,
  },
  stages: {
    "session-start": "start",
    "user-prompt-submit": "prompt",
    stop: "capture",
    "pre-compact": "capture",
    "session-end": "capture",
  },
  envelope(event, block) {
    // CodeBuddy reads the Claude Code envelope on both injection events and
    // nothing on the write-path ones (DESIGN.md §5). An empty envelope is
    // verified safe, so a stage with nothing to say answers nothing.
    if (event === "session-start" && block) {
      return { decision: "approve", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: block } };
    }
    if (event === "user-prompt-submit" && block) {
      return { decision: "approve", hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: block } };
    }
    return null;
  },
  // SessionStart context is dropped after a compaction and a --resume, so they
  // leave the note, and after a compaction the profile, for the next
  // UserPromptSubmit. `/compact` after `-c` fired no PreCompact, hence
  // SessionStart(compact) too (DESIGN.md §12).
  compactionDropsProfile: true,
  historyPointer: {
    sessionDefault: true,
    defer: (event, input) => {
      if (event === "pre-compact") return "compact";
      if (event !== "session-start") return "";
      return input.source === "compact" || input.source === "resume" ? input.source : "";
    },
  },
  // Every MCP call's `_meta` names the session in W3C baggage; inside a
  // subagent the baggage keeps the parent's id, which is the session the hooks
  // capture, while `workbuddy.ai/conversationId` names the subagent's own.
  historySessionFromMeta(meta) {
    for (const entry of String(meta.baggage || "").split(",")) {
      const [key, ...value] = entry.split("=");
      if (key.trim() !== "codebuddy.session_id") continue;
      try {
        return decodeURIComponent(value.join("=").split(";")[0].trim());
      } catch {
        return "";
      }
    }
    const id = meta["workbuddy.ai/conversationId"];
    return typeof id === "string" ? id.trim() : "";
  },
  guard(input = {}) {
    // Deny-only in effect: the hooks.json matcher leaves the shell tools out,
    // and CodeBuddy's PreToolUse has no advisory channel for a notice anyway
    // (DESIGN.md §5). The shared evaluator supplies the deny envelope.
    return preToolUseOutput(input);
  },
  prompt(input) {
    // Host-generated continuations are not user asks — never search for them.
    // The flag is not in the host docs; it was measured on the wire (DESIGN.md
    // §4).
    if (input.is_internal_continuation === true) return "";
    // The payload's `prompt` is the raw ask: host markup wraps transcript
    // records, not this field, so no stripping or sanitizing belongs here.
    const raw = input.prompt;
    if (typeof raw === "string") return raw.trim();
    if (Array.isArray(raw)) {
      return raw
        .map((part) => (typeof part === "string" ? part : part?.text || ""))
        .filter(Boolean)
        .join("\n")
        .trim();
    }
    return "";
  },
  async capture(ctx, state, event) {
    const transcript = buildCodebuddyTurns(ctx.input, state, ctx.cfg);
    if (transcript.status !== "ok") {
      ctx.log(`capture_${transcript.status}`, transcript.error ? { error: transcript.error } : {});
      return null;
    }
    const plan = buildIncrementalCapturePlan(transcript.turns, state, ctx.cfg);
    let next;
    if (plan.toSend.length > 0) {
      const result = await addAgentMessages(ctx.fetchJSON, ctx.sessionId, plan.payloads, ctx.peerId);
      next = applyIncrementalCaptureResult(state, plan, result, cleanCodebuddyText);
    } else if (shouldCommitCapture(event, ctx.cfg, state.capturedSinceCommit, 0)) {
      // Nothing new to send, but turns sent earlier are still uncommitted; a
      // session end or compaction may be their last chance.
      next = { ...state, captured: 0 };
    } else {
      return null;
    }
    let capturedSinceCommit = Number(state.capturedSinceCommit || 0) + next.captured;
    if (shouldCommitCapture(event, ctx.cfg, state.capturedSinceCommit, next.captured)) {
      const committed = await commitAgentSession(ctx.fetchJSON, ctx.sessionId, ctx.log);
      if (committed.ok || committed.pendingQueued) capturedSinceCommit = 0;
    }
    const { captured, ...persisted } = next;
    return { ...persisted, capturedSinceCommit };
  },
};
