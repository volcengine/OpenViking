/**
 * Decode a GitHub Copilot session transcript (`events.jsonl`) into capture turns.
 *
 * The Copilot harness (VS Code, the Copilot app and Copilot CLI share it) keeps
 * each session as an append-only JSONL event log and hands its path to
 * `agentStop` and `preCompact` as `transcriptPath`. Every event has an `id`,
 * so incremental capture can key on stable event ids instead of message text.
 *
 * The log also carries runtime events (usage, model routing, hook results) and
 * a system prompt; only the conversation events below become capture turns.
 * `user.message.content` is the user's own text, while `transformedContent`
 * holds the same prompt after recall injection and host reminders, which must
 * not be captured as if the user had written it.
 *
 * The format is not a documented API. This decoder only reads fields it uses
 * and degrades to fewer turns when one is missing; the tests pin the shape
 * observed from Copilot CLI 1.0.118.
 */

import {
  extractPartsFromPayload,
  shapeCaptureParts,
  shouldCaptureText,
  truncateCaptureText,
} from "../../memory-plugin-shared/lib/capture-utils.mjs";

const CAPTURED_ID_LIMIT = 2000;
const TOOL_NAME_LIMIT = 200;

function asString(value) {
  return typeof value === "string" ? value : "";
}

function jsonLine(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Parse complete JSONL lines at and after `startOffset`.
 *
 * A line without its trailing newline is still being written, so it is left
 * for the next hook: `nextOffset` points at its first byte. Unparsable complete
 * lines are skipped and consumed, because a retry would fail the same way.
 */
export function readCopilotEvents(buffer, startOffset = 0) {
  const source = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ""));
  const offset = startOffset > source.length ? 0 : Math.max(0, Number(startOffset) || 0);
  const events = [];
  let position = offset;
  while (position < source.length) {
    const newline = source.indexOf(10, position);
    if (newline === -1) break;
    const line = source.subarray(position, newline).toString("utf8").trim();
    const endOffset = newline + 1;
    if (line) {
      const event = jsonLine(line);
      if (event && typeof event === "object") events.push(event);
    }
    position = endOffset;
  }
  return { events, nextOffset: position };
}

/**
 * The tool call names seen so far, keyed by call id.
 *
 * A `tool.execution_complete` names its call but not the tool, so the name has
 * to come from the assistant message that requested it (or the start event).
 * The map survives across incremental reads because a call may start in one
 * window and finish in the next.
 */
export function collectToolNames(events, previous = {}) {
  const names = { ...previous };
  for (const event of events) {
    const data = event?.data || {};
    if (event?.type === "assistant.message") {
      for (const request of Array.isArray(data.toolRequests) ? data.toolRequests : []) {
        if (request?.toolCallId && request?.name) names[request.toolCallId] = String(request.name);
      }
    } else if (event?.type === "tool.execution_start") {
      if (data.toolCallId && data.toolName) names[data.toolCallId] = String(data.toolName);
    }
  }
  const entries = Object.entries(names);
  return entries.length <= TOOL_NAME_LIMIT
    ? Object.fromEntries(entries)
    : Object.fromEntries(entries.slice(-TOOL_NAME_LIMIT));
}

/**
 * Turn conversation events into `{id, role, parts}` records, in log order.
 *
 * Tool calls and their results are separate parts on assistant turns, linked by
 * `tool_id`; the server pairs them. A call whose result has not been written yet
 * still travels, and the result follows on the next capture.
 */
export function buildCopilotTurns(events, toolNames = {}) {
  const turns = [];
  for (const event of events) {
    const data = event?.data || {};
    const id = asString(event?.id);
    if (!id) continue;

    if (event.type === "user.message") {
      const text = asString(data.content).trim();
      if (!text) continue;
      turns.push({ id, role: "user", parts: [{ type: "text", text }] });
      continue;
    }

    if (event.type === "assistant.message") {
      const parts = [];
      const text = asString(data.content).trim();
      if (text) parts.push({ type: "text", text });
      for (const request of Array.isArray(data.toolRequests) ? data.toolRequests : []) {
        const callId = asString(request?.toolCallId);
        if (!callId) continue;
        parts.push(...extractPartsFromPayload({
          type: "tool_call",
          tool_use_id: callId,
          name: request?.name || toolNames[callId] || "",
          arguments: request?.arguments,
        }));
      }
      if (parts.length) turns.push({ id, role: "assistant", parts });
      continue;
    }

    if (event.type === "tool.execution_complete") {
      const callId = asString(data.toolCallId);
      if (!callId) continue;
      const result = data.result && typeof data.result === "object" ? data.result : {};
      const output = result.content !== undefined ? result.content : result;
      turns.push({
        id,
        role: "assistant",
        parts: extractPartsFromPayload({
          type: "tool_result",
          tool_use_id: callId,
          name: toolNames[callId] || "",
          output,
          is_error: data.success === false,
        }, { toolNameById: toolNames }),
      });
    }
  }
  return turns;
}

/**
 * The not-yet-captured turns of one transcript snapshot.
 *
 * `state.capturedIds` is the dedupe ledger when the log had to be reread from
 * the start (the file shrank, or a previous read ended mid-line); the offset
 * path skips that work on the normal append-only case. Both are needed: ids
 * survive truncation, the offset keeps the common case cheap.
 */
export function planCopilotCapture(turns, state = {}, cfg = {}) {
  const captured = new Set(Array.isArray(state.capturedIds) ? state.capturedIds : []);
  const toSend = [];
  let skipped = 0;
  for (const turn of turns) {
    if (captured.has(turn.id)) continue;
    if (turn.role === "assistant" && cfg.captureAssistantTurns === false) {
      skipped += 1;
      captured.add(turn.id);
      continue;
    }
    const shaped = shapeCaptureParts(turn.parts, turn.role, cfg);
    let parts = shaped.parts;
    // Tool parts survive a text turn the host rules drop: an "ok" beside a tool
    // call still carries evidence, and only the text is noise.
    const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n\n");
    if (text) {
      const decision = shouldCaptureText(text, turn.role, cfg, { filters: false });
      if (!decision.shouldCapture) {
        parts = parts.filter((part) => part.type !== "text");
      } else {
        const cap = cfg.captureMaxLength || 24000;
        parts = parts.map((part) => (part.type === "text"
          ? { ...part, text: truncateCaptureText(part.text, cap) }
          : part));
      }
    }
    if (shaped.dropped || parts.length === 0) {
      skipped += 1;
      captured.add(turn.id);
      continue;
    }
    const hasText = parts.some((part) => part.type === "text");
    toSend.push({ id: turn.id, role: turn.role, parts, hasText });
  }
  return { toSend, skipped, captured };
}

/** Keep the newest ids: the ledger is a bounded duplicate guard, not history. */
export function trimCapturedIds(ids) {
  return [...new Set(ids)].slice(-CAPTURED_ID_LIMIT);
}
