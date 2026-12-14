/**
 * Decode MiniMax Code's Claude Code compatible transcript projection.
 *
 * MiniMax Code hands hooks a `transcript_path` that points at a
 * `*.compatible.jsonl` (or falls back to notes/payload text when the file is
 * still missing). The record shape matches Claude Code: user/assistant
 * bookkeeping wrappers around Anthropic content blocks.
 */

import {
  collectToolNamesByIdFromEntries,
  extractPartsFromPayload,
  normalizeCaptureRole,
  sanitizeCapturedText,
} from "../../lib/capture-utils.mjs";
import { resumeTurns } from "../../lib/flow/turns.mjs";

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

function normalizeRecord(record) {
  if (!record || typeof record !== "object") return null;
  let role = record.role;
  let content;
  let hostAuthored = false;
  let turnId = String(record.uuid || record.id || "").trim() || undefined;
  if (record.content !== undefined) {
    content = record.content;
  } else if (record.message && typeof record.message === "object") {
    if (record.type !== undefined && record.type !== "user" && record.type !== "assistant") return null;
    hostAuthored = record.isCompactSummary === true || record.isMeta === true;
    role = record.message.role || role;
    content = record.message.content;
  }
  return {
    role,
    content: Array.isArray(content) ? content.map(normalizeBlock) : content,
    hostAuthored,
    turnId,
  };
}

function extractMcodeTurns(records) {
  const payloads = (records || []).map(normalizeRecord).filter(Boolean);
  const toolNames = collectToolNamesByIdFromEntries(payloads);
  const turns = [];
  for (const [index, payload] of payloads.entries()) {
    const role = normalizeCaptureRole(payload.role);
    if (!role) continue;
    const parts = extractPartsFromPayload(payload, { toolMaxChars: Infinity, toolNameById: toolNames });
    if (parts.length === 0) continue;
    if (payload.hostAuthored) {
      turns.push({ role, content: "", turnId: payload.turnId || String(index), payload: { role, content: [] } });
      continue;
    }
    const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n\n");
    const turn = { role, content: text, turnId: payload.turnId || String(index) };
    if (parts.some((part) => part.type !== "text")) turn.payload = { role, content: payload.content };
    turns.push(turn);
  }
  return turns;
}

function payloadTurns(payload, notes) {
  const reply = payload.last_assistant_message || payload.responseText || payload.response || "";
  const prompt = payload.prompt || notes.findLast?.((note) => note.prompt)?.prompt
    || notes.filter((note) => note.prompt).at(-1)?.prompt || "";
  return [
    { role: "user", content: sanitizeCapturedText(String(prompt || "")), turnId: "payload-user" },
    { role: "assistant", content: String(reply || "").trim(), turnId: "payload-assistant" },
  ].filter((turn) => turn.content);
}

/** @param {import("../../lib/flow/host.d.mts").DecodeInput} input */
export function decode({ text, cursor, notes = [], payload = {} }) {
  return resumeTurns(text ? extractMcodeTurns(parseTranscript(text)) : payloadTurns(payload, notes), cursor);
}
