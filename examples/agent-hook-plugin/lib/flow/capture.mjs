/**
 * Capture: send the turns the host's transcript holds past the session's
 * cursor, move the cursor to the last one the server or the offline queue took,
 * and commit when it is time. Turn end, compaction, session end and a late
 * catch-up are this one function; only the commit rule tells them apart.
 */

import { open, readFile } from "node:fs/promises";

import {
  addAgentMessages,
  readHookState,
  withAgentHookLock,
  writeHookState,
} from "../agent-hook-runtime.mjs";
import { buildCaptureMessage, hasCaptureTrigger, isCaptureEnabled } from "../capture-utils.mjs";
import { isAuthFailure } from "../retryable.mjs";
import { commitWhenDue, ensureCommitPolicy } from "./commit.mjs";
import { appendNote, clearNotes, readNotes } from "./notes.mjs";
import { deferContext } from "./pointer.mjs";

const BOUNDARY = { compactSoon: "compact", end: "end" };
const LOCK_WAIT_MS = 5000;
const STALE_LOCK_MS = 60_000;
const LOCK_HEARTBEAT_MS = 10_000;
// An in-process host's events queue behind one another in this process and
// have no transcript to catch up from, so they wait for their turn.
const IN_PROCESS_WAIT_MS = 10 * 60_000;

// ZCode records full request snapshots. Read from EOF so that even when the
// cursor is stale or absent, the newest complete JSONL records fit in memory.
async function readTail(path, field, anchor, log) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const floor = Math.max(0, size - 128 * 1024 * 1024);
    const lines = [];
    let end = size;
    const partial = [];
    const needle = anchor && JSON.stringify(String(anchor)).slice(1, -1);
    while (end > floor) {
      const start = Math.max(floor, end - 8 * 1024 * 1024);
      const chunk = Buffer.allocUnsafe(end - start);
      const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
      if (bytesRead !== chunk.length) throw new Error("Transcript changed during read");
      end = start;
      // Keep the unfinished line as bytes until its UTF-8 prefix is available.
      let right = chunk.length;
      while (right > 0) {
        const newline = chunk.lastIndexOf(10, right - 1);
        const part = chunk.subarray(newline + 1, right);
        if (newline < 0 && start > 0) {
          partial.push(part);
          break;
        }
        const bytes = partial.length ? Buffer.concat([...partial, part].reverse()) : part;
        partial.length = 0;
        right = newline;
        if (!bytes.length) continue;
        const line = bytes.toString("utf8");
        if (needle && line.includes(needle)) {
          try {
            if (String(JSON.parse(line)?.[field]) === String(anchor)) {
              // An empty string asks the optional host to replay its payload.
              return lines.reverse().join("\n") || "\n";
            }
          } catch { /* Like parseJsonl, ignore incomplete records. */ }
        }
        lines.push(line);
        if (lines.length === 100_000) {
          log?.("capture_transcript_bounded", { size, scannedBytes: size - start });
          return lines.reverse().join("\n");
        }
      }
    }
    if (floor) log?.("capture_transcript_bounded", { size, scannedBytes: size - floor });
    return lines.reverse().join("\n");
  } finally {
    await file.close();
  }
}

export async function readTranscript(host, ref, { cursor, log } = {}) {
  const kind = host.facts?.transcript;
  const none = { status: "ok", text: "" };
  if (!ref && kind === false) return none;
  const path = ref && host.locate ? await host.locate(ref) : ref;
  if (!path) return kind === "optional" ? none : { status: "missing" };
  const anchorField = host.facts?.transcriptAnchorField;
  try {
    if (anchorField) {
      const text = await readTail(path, anchorField, cursor?.lastTurnId, log);
      return { status: "ok", text };
    }
    return { status: "ok", text: await readFile(path, "utf8") };
  } catch (error) {
    if (kind === "optional") {
      if (error?.code !== "ENOENT") log?.("capture_transcript_fallback", { error: error?.code });
      return none;
    }
    // Not an empty transcript: a read that failed must not acknowledge turns
    // nobody saw.
    return { status: "unreadable", error: error?.code || "read_failed" };
  }
}

/** How many of `messages` (null where a turn has nothing to send) come before the first unsettled send. */
function settledTurns(messages, settledSends) {
  let sends = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (!messages[index]) continue;
    if (sends === settledSends) return index;
    sends += 1;
  }
  return messages.length;
}

const messageText = (message) => message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");

/** The session message each decoded turn is sent as; null where a turn has nothing to send. */
export function turnMessages(decoded, cfg) {
  return decoded.turns.map((turn) => {
    const message = buildCaptureMessage(
      turn.payload || { role: turn.role, content: turn.content },
      turn.role,
      cfg,
      { toolNameById: decoded.toolNames },
    );
    if (!message) return message;
    return {
      ...message,
      ...(turn.turnId ? { turn_id: turn.turnId } : {}),
      ...(turn.peer ? { peer_id: turn.peer } : {}),
      ...(turn.createdAt ? { created_at: turn.createdAt } : {}),
    };
  });
}

async function captureTurns(ctx, state, stateFile) {
  const { host, cfg, log } = ctx;
  const boundary = BOUNDARY[ctx.stage] || "";
  // Until this flow stores a cursor, the one an earlier version of the plugin
  // left: in a file of the host's own, or in the session state. What that
  // version sent may still be uncommitted, so the next boundary commits.
  const legacy = state.cursor === undefined ? host.legacyCursor?.(ctx.nativeSessionId, ctx.read) : undefined;
  const cursor = state.cursor ?? legacy ?? state;
  const source = await readTranscript(host, ctx.read.transcript, { cursor, log });
  if (source.status !== "ok") {
    ctx.outcome.error = `transcript_${source.status}`;
    log(`capture_${source.status}`, source.error ? { error: source.error } : {});
    return state;
  }
  const notes = await readNotes(stateFile);
  if (legacy !== undefined) state = { ...state, capturedSinceCommit: Math.max(1, Number(state.capturedSinceCommit) || 0) };
  const decoded = host.decode({
    text: source.text,
    cursor,
    notes,
    payload: ctx.payload,
    cfg,
  });
  // A compaction can fire in the middle of a turn, so the last assistant
  // message may still grow and waits for the next capture, where the host's
  // transcript will still have it.
  const held = boundary === "compact" && !host.facts?.compactionDropsTranscript
    && decoded.turns.at(-1)?.role === "assistant" ? 1 : 0;
  const messages = turnMessages(decoded, cfg).slice(0, decoded.turns.length - held);
  // Keyword mode keeps a batch only when the user said something worth
  // remembering; a batch it drops is settled.
  const wanted = cfg.captureMode !== "keyword"
    || messages.some((message) => message?.role === "user" && hasCaptureTrigger(messageText(message)));
  const sends = wanted ? messages.filter(Boolean) : [];

  let sent = 0;
  let captured = 0;
  let settled = messages.length;
  if (sends.length > 0) {
    // A boundary commits by itself; a session that goes on gets the policy at its next turn end.
    if (!boundary) state = { ...state, ...await ensureCommitPolicy(ctx, state) };
    // A host that calls the event again until it succeeds keeps the turns itself;
    // the offline queue is for events nobody would repeat.
    const queue = !host.redeliverEvents?.includes(ctx.event);
    const result = await addAgentMessages(ctx.fetchJSON, ctx.sessionId, sends, ctx.peerId, { ...cfg, queue });
    sent = result.sent;
    captured = result.sent + result.queued;
    // Content the server refused will never land, so the request it refused
    // is settled like a sent one. What was refused for the credentials, could
    // not even be queued, or came after the refused request and was never
    // sent, stays for the next capture.
    const taken = result.sent + result.queued + (isAuthFailure(result) ? 0 : result.refused);
    const unsettled = sends.length - taken;
    settled = settledTurns(messages, taken);
    log("capture", { sent, queued: result.queued, failed: result.failed, held: unsettled });
    ctx.outcome.capture = { sent, queued: result.queued, failed: result.failed, held: unsettled };
  }

  let next = state;
  // An adopted cursor is stored even when nothing new settled, so the earlier
  // version's file is read once.
  if (settled > 0 || legacy !== undefined) next = { ...next, cursor: decoded.cursorAfter(settled) };
  // Every turn the notes could add to is settled, so they have served.
  if (notes.length > 0 && settled > 0 && settled === decoded.turns.length) await clearNotes(stateFile);
  // A queued message counts: it reaches the session before the commit does.
  if (boundary || captured > 0) {
    const commit = await commitWhenDue(ctx, next, { boundary, captured });
    if (Object.keys(commit).some((key) => commit[key] !== next[key])) next = { ...next, ...commit };
  }
  return next;
}

/**
 * How long a capture waits for the session lock. A boundary event that loses
 * it to a slow turn end would drop the final commit: a detached one waits up
 * to the stale-lock age, one the host is waiting for half its budget.
 */
function lockWaitMs(ctx) {
  if (ctx.inProcess) return IN_PROCESS_WAIT_MS;
  if (!BOUNDARY[ctx.stage]) return LOCK_WAIT_MS;
  return ctx.detached ? STALE_LOCK_MS : Math.max(LOCK_WAIT_MS, ctx.budgetMs / 2);
}

export async function capture(ctx) {
  const { host } = ctx;
  const enabled = isCaptureEnabled(ctx.cfg);
  const done = await withAgentHookLock(host.id, ctx.stateKey, async (stateFile) => {
    const read = await readHookState(host.id, ctx.stateKey, ctx.cfg);
    let state = deferContext(ctx, read);
    if (enabled) {
      if (ctx.read.note) await appendNote(stateFile, ctx.read.note);
      if (ctx.stage !== "toolResult") state = await captureTurns(ctx, state, stateFile);
    }
    if (state !== read) await writeHookState(host.id, ctx.stateKey, state, ctx.cfg);
    return true;
  }, { hookStateDir: ctx.cfg.hookStateDir, waitMs: enabled ? lockWaitMs(ctx) : LOCK_WAIT_MS, staleMs: STALE_LOCK_MS, heartbeatMs: LOCK_HEARTBEAT_MS });
  if (!done) {
    ctx.outcome.error = "lock_timeout";
    ctx.log("capture_lock_timeout");
  }
  return {};
}
