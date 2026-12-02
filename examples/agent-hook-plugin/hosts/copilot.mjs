import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { commitAgentSession } from "../../memory-plugin-shared/lib/agent-hook-runtime.mjs";
import { sendSessionMessages } from "../../memory-plugin-shared/lib/batch-send.mjs";
import { isCaptureEnabled } from "../../memory-plugin-shared/lib/capture-utils.mjs";
import {
  DEFAULT_TOOL_HINTS,
  evaluateUriGuard,
} from "../../memory-plugin-shared/lib/uri-guard.mjs";
import {
  buildCopilotTurns,
  collectToolNames,
  planCopilotCapture,
  readCopilotEvents,
  trimCapturedIds,
} from "./copilot-turns.mjs";

// GitHub Copilot's file tools use the harness names (`view`, `create`), while the
// shared guard's table is keyed by Claude names. Map the two, and only those:
// `edit` already matches, and a shell command carries a URI as data too often to
// deny. The host's Copilot envelope only has a deny channel, no notice channel.
const COPILOT_HINTS = {
  ...DEFAULT_TOOL_HINTS,
  view: DEFAULT_TOOL_HINTS.read,
  create: DEFAULT_TOOL_HINTS.write,
};

function commitThreshold(cfg) {
  const value = Number(cfg.commitTurnThreshold);
  return Number.isFinite(value) && value > 0 ? value : 8;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * sessionEnd runs while the harness is still flushing the last turn's
 * assistant message. Wait until the log stops growing (bounded) before the
 * final read, or the closing answer is always one turn behind.
 */
async function waitForStableTranscript(path, { maxMs = 600, quietMs = 60 } = {}) {
  const deadline = Date.now() + maxMs;
  let previous = -1;
  while (Date.now() < deadline) {
    let size = -1;
    try { size = (await stat(path)).size; } catch { return; }
    if (size > 0 && size === previous) return;
    previous = size;
    await sleep(quietMs);
  }
}

function copilotStateRoot(env = process.env) {
  const home = String(env.COPILOT_HOME || "").trim();
  return home ? join(home, "session-state") : join(homedir(), ".copilot", "session-state");
}

/**
 * `agentStop` and `preCompact` name the transcript, `sessionEnd` does not. The
 * shared harness keeps every session at `<COPILOT_HOME>/session-state/<id>/events.jsonl`;
 * fall back to that path so a session that ends before the agentStop checkpoint
 * is written still gets its last turn.
 */
export function copilotTranscriptPath(sessionId, env = process.env) {
  const id = String(sessionId || "");
  return /^[0-9a-f-]{20,}$/i.test(id) ? join(copilotStateRoot(env), id, "events.jsonl") : "";
}

async function updateTranscript(ctx, state, event) {
  const transcriptPath = String(
    ctx.input.transcriptPath
      || ctx.input.transcript_path
      || state.transcriptPath
      || copilotTranscriptPath(ctx.nativeSessionId),
  );
  if (!transcriptPath) {
    ctx.log("capture_skip", { reason: "no_transcript_path", event });
    return { state, complete: false, readable: false };
  }
  if (event === "sessionEnd") await waitForStableTranscript(transcriptPath);
  let buffer;
  try {
    buffer = await readFile(transcriptPath);
  } catch (error) {
    ctx.log("capture_skip", { reason: "unreadable_transcript", error: error?.code || String(error) });
    return { state: { ...state, transcriptPath }, complete: false, readable: false };
  }

  const { events, nextOffset } = readCopilotEvents(buffer, state.transcriptOffset || 0);
  const toolNames = collectToolNames(events, state.toolNames || {});
  const turns = buildCopilotTurns(events, toolNames);
  const plan = planCopilotCapture(turns, state, ctx.cfg);
  const payloads = plan.toSend.map(({ role, parts }) => ({
    role,
    parts,
    ...(ctx.peerId ? { peer_id: ctx.peerId } : {}),
  }));

  let sent = 0;
  let queued = 0;
  if (payloads.length > 0) {
    const result = await sendSessionMessages(ctx.fetchJSON, ctx.sessionId, payloads);
    sent = result.sent;
    queued = result.queued;
    if (result.failed) {
      ctx.log("capture_partial", {
        sent,
        failed: result.failed,
        retryable: Boolean(result.retryable),
        error: result.lastError?.message || result.lastError || undefined,
      });
    }
  }

  const acknowledged = plan.toSend.slice(0, sent);
  const complete = sent === plan.toSend.length;
  const capturedIds = trimCapturedIds([
    ...plan.captured,
    ...acknowledged.map((item) => item.id),
  ]);
  const next = {
    ...state,
    transcriptPath,
    toolNames,
    capturedIds,
    // The offset only moves when every payload in this window is accounted for.
    // A partial send rescans the window next time and dedupes by event id, so a
    // failed batch is retried without a second copy in the pending queue.
    transcriptOffset: complete ? nextOffset : (state.transcriptOffset || 0),
    capturedSinceCommit: Number(state.capturedSinceCommit || 0)
      + acknowledged.filter((item) => item.hasText).length,
  };
  if (queued) ctx.log("capture_queued", { queued });
  return { state: next, complete, readable: true };
}

async function commitIfDue(ctx, state, event, complete) {
  if (!complete) return state;
  if (event === "agentStop") {
    if (Number(state.capturedSinceCommit || 0) < commitThreshold(ctx.cfg)) return state;
  }
  if (event === "preCompact" && ctx.cfg.autoCommitOnCompact === false) return state;
  const result = await commitAgentSession(ctx.fetchJSON, ctx.sessionId, ctx.log);
  if (result.ok || result.pendingQueued) {
    return { ...state, capturedSinceCommit: 0 };
  }
  return state;
}

export const copilot = {
  prefix: "cp-",
  capturesOnlyWhenEnabled: true,
  // sessionEnd runs about 30 ms after agentStop and cannot wait out a lock that
  // agentStop still holds within one attempt, so it is retried like the other
  // hosts' terminal captures.
  terminalCaptureEvents: ["preCompact", "sessionEnd"],
  requestBudgets: {
    sessionStart: 25_000,
    userPromptSubmitted: 17_000,
    agentStop: 25_000,
    preCompact: 25_000,
    // Retries can spend several attempts waiting for the lock, so the budget has
    // to leave room for the capture and commit that follow it.
    sessionEnd: 20_000,
  },
  stages: {
    sessionStart: "start",
    userPromptSubmitted: "prompt",
    agentStop: "capture",
    preCompact: "capture",
    sessionEnd: "capture",
  },
  envelope(event, block) {
    // Copilot reads additionalContext on sessionStart and userPromptSubmitted;
    // every other event only accepts an empty object or a decision.
    if ((event === "sessionStart" || event === "userPromptSubmitted") && block) {
      return { additionalContext: block };
    }
    return {};
  },
  historyPointer: {
    sessionDefault: true,
    inject: (event, input) => (event === "sessionStart" && input.source === "resume" ? "resume" : ""),
    defer: (event) => (event === "preCompact" ? "compact" : ""),
  },
  guard(input = {}) {
    const toolName = input.toolName || input.tool_name || "";
    const toolInput = input.toolArgs ?? input.tool_input ?? {};
    const decision = evaluateUriGuard(toolName, toolInput, { hints: COPILOT_HINTS });
    if (!decision) return {};
    return {
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    };
  },
  prompt(input) {
    return typeof input.prompt === "string" ? input.prompt.trim() : "";
  },
  async capture(ctx, state, event) {
    if (!isCaptureEnabled(ctx.cfg)) return state;
    const { state: next, complete, readable } = await updateTranscript(ctx, state, event);
    // sessionEnd only commits a tail it could read, or a session that has
    // nothing pending since the last commit. A missing transcript must not make
    // an unsent tail look archived.
    if (event === "sessionEnd") {
      if (!complete && readable) return next;
      // An unreadable transcript says nothing about what earlier events already
      // captured: commit those turns, and do not commit an empty session.
      if (!complete && Number(next.capturedSinceCommit || 0) === 0) return next;
      const result = await commitAgentSession(ctx.fetchJSON, ctx.sessionId, ctx.log);
      return result.ok || result.pendingQueued ? { ...next, capturedSinceCommit: 0 } : next;
    }
    return commitIfDue(ctx, next, event, complete);
  },
};
