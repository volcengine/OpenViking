/**
 * Decode MiniMax Code's hook transcript, the Claude Code compatible projection
 * at `transcript_path` (`*.compatible.jsonl`), into the turns not yet captured
 * (DESIGN.md §6).
 *
 * MiniMax Code rewrites the whole file from its own history whenever that
 * history is replaced (a compaction, a resume), so a record's position is no
 * cursor. Each record's uuid is `projection-<index>-<16 hex>`: the index is the
 * message's position in the current projection, the hash is the same for the
 * same message in every projection. The hash is the turn id.
 *
 * What a record holds:
 *
 * - `user` with text: the prompt, behind the host's own `<system-reminder>`
 *   (stripped by the shared sanitizer) and, where a SessionStart or
 *   UserPromptSubmit hook answered, one `<plugin-hook-context>` wrapper that
 *   holds this plugin's own context. The wrapper is removed here, so it is
 *   never captured back.
 * - `user` with `tool_result` blocks: a tool's result, sent as an assistant
 *   turn of its own, named after its call. A PreToolUse notice arrives as a
 *   separate `<plugin-hook-context>` text block inside the result and is
 *   dropped.
 * - `assistant`: text and `tool_use` blocks. Thinking is written as a text
 *   block whose text is the JSON of the original block; those are dropped.
 * - `system`: the compaction summary, which the host wrote. Skipped.
 */

import { parseJsonl, resumeTurns } from "../../lib/flow/turns.mjs";

const PROJECTION_UUID = /^projection-\d+-([0-9a-f]{16})$/;
const THINKING_TYPES = new Set(["thinking", "redacted_thinking"]);
const HOOK_OPEN = "<plugin-hook-context>";
const HOOK_CLOSE = "</plugin-hook-context>";
const REMINDER_OPEN = "<system-reminder";
const REMINDER_CLOSE = "</system-reminder>";

function contentBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((block) => block && typeof block === "object") : [];
}

const isText = (block) => block.type === "text" && typeof block.text === "string";

/** A text block that carries a thinking block as JSON. */
function isThinking(block) {
  const text = block.text.trim();
  if (!text.startsWith("{")) return false;
  try {
    return THINKING_TYPES.has(JSON.parse(text)?.type);
  } catch {
    return false;
  }
}

function skipSpace(text, at) {
  while (at < text.length && /\s/.test(text[at])) at++;
  return at;
}

/** The prompt without the hook context MiniMax Code put ahead of it (indexOf only, linear). */
function stripLeadingHookContext(text) {
  let at = skipSpace(text, 0);
  // The host's reminders stay; the shared sanitizer removes them.
  while (text.startsWith(REMINDER_OPEN, at)) {
    const close = text.indexOf(REMINDER_CLOSE, at);
    if (close < 0) return text;
    at = skipSpace(text, close + REMINDER_CLOSE.length);
  }
  if (!text.startsWith(HOOK_OPEN, at)) return text;
  const close = text.indexOf(HOOK_CLOSE, at + HOOK_OPEN.length);
  return close < 0 ? text : text.slice(0, at) + text.slice(skipSpace(text, close + HOOK_CLOSE.length));
}

/** Whether `text`, trimmed, is hook context from its first character to its last. */
function isWholeHookContext(text) {
  const trimmed = text.trim();
  return trimmed.startsWith(HOOK_OPEN) && trimmed.endsWith(HOOK_CLOSE);
}

function resultOutput(content) {
  return contentBlocks(content)
    .filter((block) => isText(block) && !isWholeHookContext(block.text))
    .map((block) => block.text)
    .join("\n");
}

function recordTurn(record) {
  const blocks = contentBlocks(record?.message?.content);
  const uuid = typeof record?.uuid === "string" ? record.uuid : "";
  const turnId = PROJECTION_UUID.exec(uuid)?.[1] || uuid;
  const createdAt = typeof record.timestamp === "string" && record.timestamp ? { createdAt: record.timestamp } : {};
  if (record.type === "user") {
    const results = blocks.filter((block) => block.type === "tool_result");
    if (results.length > 0) {
      const content = results.map((block) => ({
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        output: resultOutput(block.content),
        is_error: Boolean(block.is_error),
      }));
      return { role: "assistant", content: "", turnId, ...createdAt, payload: { role: "assistant", content } };
    }
    const text = blocks.filter(isText).map((block) => stripLeadingHookContext(block.text)).join("\n\n");
    return text.trim() ? { role: "user", content: text, turnId, ...createdAt } : null;
  }
  if (record.type === "assistant") {
    const kept = blocks.filter((block) => (isText(block) && !isThinking(block)) || block.type === "tool_use");
    if (!kept.some((block) => block.type === "tool_use" || block.text.trim())) return null;
    const text = kept.filter(isText).map((block) => block.text).join("\n\n");
    const turn = { role: "assistant", content: text, turnId, ...createdAt };
    if (kept.some((block) => block.type === "tool_use")) turn.payload = { role: "assistant", content: kept };
    return turn;
  }
  return null;
}

/** @param {import("../../lib/flow/host.d.mts").DecodeInput} input */
export function decode({ text, cursor }) {
  return resumeTurns(parseJsonl(text).map(recordTurn).filter(Boolean), cursor);
}
