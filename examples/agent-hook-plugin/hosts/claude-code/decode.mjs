/**
 * Decode Claude Code's transcript into the turns not yet captured.
 *
 * Claude Code writes JSONL of Anthropic messages wrapped in bookkeeping
 * records; older transcripts are one JSON array. A `tool_result` nests its
 * output in a content array of text blocks and names the call it answers by id,
 * so it is flattened before the part builder sees it.
 *
 * The cursor is `{ capturedTurnCount, turnScheme }`: an index into every
 * user/assistant record that yields a part. Host-authored records in the
 * user's role (the compaction summary, `isMeta` skill bodies and command
 * caveats) are counted but never sent, so a cursor written before they were
 * recognised still lines up. Cursors adopted from the pre-shared-flow state
 * file (marked scheme 1) counted `api-request-blob` rows too, so they are
 * remapped once through that old counting rule whether or not they exceed the
 * decoded length; new cursors carry scheme 2.
 */

import {
  collectToolNamesByIdFromEntries,
  extractPartsFromPayload,
  normalizeCaptureRole,
} from "../../lib/capture-utils.mjs";

export const TURN_SCHEME = 2;
// The state file written before the shared capture flow counted api-request-blob rows.
export const LEGACY_TURN_SCHEME = 1;

export function parseTranscript(text) {
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data)) return data;
  } catch { /* JSONL */ }
  const records = [];
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return records;
}

function toolResultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function normalizeBlock(block) {
  if (!block || typeof block !== "object" || block.type !== "tool_result") return block;
  return {
    type: "tool_result",
    tool_use_id: block.tool_use_id,
    output: toolResultText(block.content),
    is_error: Boolean(block.is_error),
  };
}

function normalizeRecord(record, { includeBookkeeping = false } = {}) {
  if (!record || typeof record !== "object") return null;
  let role = record.role;
  let content;
  let hostAuthored = false;
  if (record.content !== undefined) {
    content = record.content;
  } else if (record.message && typeof record.message === "object") {
    // Bookkeeping records (e.g. `api-request-blob`) repeat a message already in
    // the transcript; only user/assistant records are the conversation.
    if (!includeBookkeeping && record.type !== undefined && record.type !== "user" && record.type !== "assistant") return null;
    hostAuthored = record.isCompactSummary === true || record.isMeta === true;
    role = record.message.role || role;
    content = record.message.content;
  }
  return {
    role,
    content: Array.isArray(content) ? content.map(normalizeBlock) : content,
    hostAuthored,
  };
}

function payloadTurn(payload, toolNames) {
  if (!payload) return null;
  const role = normalizeCaptureRole(payload.role);
  if (!role) return null;
  const parts = extractPartsFromPayload(payload, { toolMaxChars: Infinity, toolNameById: toolNames });
  if (parts.length === 0) return null;
  return { role, payload: { role, content: payload.content }, parts, hostAuthored: payload.hostAuthored };
}

function compileTranscript(records) {
  const payloads = (records || []).map((record) => normalizeRecord(record));
  const toolNames = collectToolNamesByIdFromEntries(payloads.filter(Boolean));
  const turns = [];
  const flags = [];
  for (const payload of payloads) {
    const turn = payloadTurn(payload, toolNames);
    flags.push(Boolean(turn));
    if (turn) turns.push(turn);
  }
  return { turns, toolNames, flags };
}

function bookkeepingTurn(record) {
  if (!record || typeof record !== "object" || !record.message || typeof record.message !== "object") return false;
  if (record.type === undefined || record.type === "user" || record.type === "assistant") return false;
  const payload = normalizeRecord(record, { includeBookkeeping: true });
  return payload ? payloadTurn(payload, {}) !== null : false;
}

/**
 * Map a count from the old rule (which also counted `api-request-blob` rows) to
 * the current turn index, or null when the transcript never held that many old turns.
 */
function legacyCursorStart(records, newFlags, saved) {
  let oldCount = 0;
  let newCount = 0;
  for (let index = 0; index < records.length; index += 1) {
    if (newFlags[index]) newCount += 1;
    if (newFlags[index] || bookkeepingTurn(records[index])) {
      oldCount += 1;
      if (oldCount === saved) return newCount;
    }
  }
  return null;
}

const textOf = (parts) => parts.filter((part) => part.type === "text").map((part) => part.text);

// last_assistant_message is the text of the turn's final message, which
// follows its last tool result; the transcript writes each block as a line.
function holdsAnswer(turns, answer) {
  const start = turns.findLastIndex((turn) => turn.role === "user") + 1;
  const text = turns.slice(start).flatMap((turn) => textOf(turn.parts)).join("");
  return text.replace(/\s+/g, "") === answer.replace(/\s+/g, "");
}

/** @param {import("../../lib/flow/host.d.mts").DecodeInput} input */
export function decode({ text, cursor, payload = {}, cfg = {} }) {
  const records = parseTranscript(text);
  const { turns: all, toolNames, flags } = compileTranscript(records);
  const rawCount = Number(cursor?.capturedTurnCount);
  const saved = Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : 0;
  let start = Math.min(saved, all.length);
  if (cursor?.turnScheme === LEGACY_TURN_SCHEME) {
    const migrated = legacyCursorStart(records, flags, saved);
    if (migrated !== null) start = migrated;
  }
  const turns = all.slice(start).map((turn) => (turn.hostAuthored
    ? { role: turn.role, content: "", payload: { role: turn.role, content: [] } }
    : { role: turn.role, content: textOf(turn.parts).join("\n\n"), payload: turn.payload }));
  const counted = turns.length;
  // Claude Code writes the transcript asynchronously, so at Stop it may not
  // hold the final answer yet. The answer taken from the payload is left out of
  // the cursor: should the transcript catch up later, it goes out twice rather
  // than not at all.
  const answer = cfg.captureLastAssistantOnStop && !payload.agent_transcript_path
    ? String(payload.last_assistant_message || "").trim()
    : "";
  if (answer && !holdsAnswer(all, answer)) {
    turns.push({ role: "assistant", content: answer, payload: { role: "assistant", content: [{ type: "text", text: answer }] } });
  }
  return {
    turns,
    toolNames,
    cursorAfter: (count) => ({
      capturedTurnCount: start + Math.min(count, counted),
      turnScheme: TURN_SCHEME,
    }),
  };
}
