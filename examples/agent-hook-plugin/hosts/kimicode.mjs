import { addAgentMessages, commitAgentSession } from "../../memory-plugin-shared/lib/agent-hook-runtime.mjs";
import { evaluateUriGuard } from "../../memory-plugin-shared/lib/uri-guard.mjs";
import {
  applyIncrementalCaptureResult,
  buildIncrementalCapturePlan,
} from "./incremental-turn-capture.mjs";
import { buildKimicodeTurns, cleanKimicodeText } from "./kimicode-turns.mjs";

export function shouldCommitKimicodeCapture(event, cfg = {}, previous = 0, captured = 0) {
  const uncommitted = Number(previous || 0) + captured;
  if (uncommitted <= 0) return false;
  if (event === "interrupt" || event === "session-end") return true;
  if (event === "pre-compact") return cfg.autoCommitOnCompact !== false;
  return uncommitted >= Number(cfg.commitTurnThreshold || Infinity);
}

function promptParts(input) {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return "";
  return input.map((part) => (typeof part === "string" ? part : part?.text || "")).filter(Boolean).join("\n");
}

export const kimicode = {
  prefix: "kc-",
  tracksPendingPrompt: true,
  capturesOnlyWhenEnabled: true,
  detachesCapture: true,
  terminalCaptureEvents: ["pre-compact", "session-end"],
  profileStage: "first-prompt",
  // Kimi drops a hook entry that carries any key beyond event, matcher,
  // command and timeout, so the replay bound lives here, not in the manifest.
  pendingReplayLimit: 2,
  requestBudgets: {
    "session-start": 25_000,
    "user-prompt-submit": 17_000,
    interrupt: 2_000,
  },
  stages: {
    "session-start": "start",
    "user-prompt-submit": "prompt",
    stop: "capture",
    "pre-compact": "capture",
    "session-end": "capture",
    interrupt: "capture-sync",
  },
  envelope(event, block) {
    return event === "user-prompt-submit" ? block || null : null;
  },
  // Only UserPromptSubmit output reaches the model, and the MCP server cannot
  // tell which session calls it.
  historyPointer: {
    sessionDefault: false,
    defer: (event, input) => {
      if (event === "pre-compact") return "compact";
      return event === "session-start" && input.source === "resume" ? "resume" : "";
    },
  },
  guard(input = {}) {
    const decision = evaluateUriGuard(input.tool_name, input.tool_input || {}, {
      guarded: new Set(["read", "glob", "grep"]),
    });
    if (!decision) return {};
    return {
      hookSpecificOutput: {
        permissionDecision: "deny",
        permissionDecisionReason: decision.reason,
      },
    };
  },
  prompt(input) {
    return cleanKimicodeText(promptParts(input.prompt));
  },
  async capture(ctx, state, event) {
    const transcript = buildKimicodeTurns(ctx.input, state);
    if (transcript.status !== "ok") {
      ctx.log(`capture_${transcript.status}`, transcript.error ? { error: transcript.error } : {});
      return null;
    }
    const plan = buildIncrementalCapturePlan(transcript.turns, state, ctx.cfg);
    let next;
    if (plan.toSend.length > 0) {
      const result = await addAgentMessages(ctx.fetchJSON, ctx.sessionId, plan.payloads, ctx.peerId);
      next = applyIncrementalCaptureResult(state, plan, result, cleanKimicodeText);
    } else if (shouldCommitKimicodeCapture(event, ctx.cfg, state.capturedSinceCommit, 0)) {
      // Nothing new to send, but turns sent earlier are still uncommitted; a
      // session end, interrupt or compaction may be their last chance.
      next = { ...state, captured: 0 };
    } else {
      return null;
    }
    let capturedSinceCommit = Number(state.capturedSinceCommit || 0) + next.captured;
    if (shouldCommitKimicodeCapture(event, ctx.cfg, state.capturedSinceCommit, next.captured)) {
      const committed = await commitAgentSession(ctx.fetchJSON, ctx.sessionId, ctx.log);
      if (committed.ok || committed.pendingQueued) capturedSinceCommit = 0;
    }
    const { captured, ...persisted } = next;
    return { ...persisted, capturedSinceCommit };
  },
};
