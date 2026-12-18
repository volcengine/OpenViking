/**
 * Decode MiniMax Code's hook transcript, the Claude Code compatible projection
 * at `transcript_path` (`*.compatible.jsonl`), into the turns not yet captured
 * (DESIGN.md §8).
 *
 * MiniMax Code rewrites the whole file from its own history whenever that
 * history is replaced (a compaction, a resume), so a record's position is no
 * cursor. Each record's uuid is `projection-<index>-<16 hex>`: the index is the
 * message's position in the current projection, the hash is derived from the
 * session id, the message's role and timestamp (and a tool result's call id),
 * so it is the same for the same message in every projection. The hash is the
 * turn id; a second record with the same hash in one file (two messages of one
 * role in the same millisecond) gets an ordinal suffix, so no turn is dropped
 * as a duplicate.
 *
 * What a record holds:
 *
 * - `user` with text: the prompt, behind the host's own `<system-reminder>`
 *   (stripped by the shared sanitizer) and, where a SessionStart or
 *   UserPromptSubmit hook answered, one `<plugin-hook-context>` wrapper. That
 *   wrapper holds this plugin's own `<openviking-context>` blocks and is
 *   removed here, so it is never captured back. It ends at the first
 *   `</plugin-hook-context>` outside those blocks: a recalled memory may quote
 *   the closing tag (recall escapes only `<openviking-context>` tags).
 * - `user` with `tool_result` blocks: a tool's result, sent as an assistant
 *   turn of its own, named after its call. A PreToolUse notice arrives as a
 *   separate `<plugin-hook-context>` text block inside the result and is
 *   dropped. Under PTC (tools called inside `run_code`) the guard's bash notice
 *   is kept twice in one text block: as plain text at its head, and inside the
 *   program's JSON output as a JSON-escaped `<plugin-hook-context>` block. Both
 *   copies are cut out, recognised by the notice's fixed first and last words;
 *   the rest of the output stays as it is.
 * - `assistant`: text and `tool_use` blocks. Thinking is written as a text
 *   block whose text is the JSON of the original block
 *   (`{"type":"thinking","thinking":…,"thinkingSignature":…}`); those blocks
 *   are dropped, signature included.
 * - `system`: the compaction summary (`subtype: "compactionSummary"`), which
 *   the host wrote, not the conversation. Skipped.
 */

import { GUARD_NOTICE_PREFIX, GUARD_NOTICE_SUFFIX } from "../../lib/uri-guard.mjs";
import { parseJsonl, resumeTurns } from "../../lib/flow/turns.mjs";

const PROJECTION_UUID = /^projection-\d+-([0-9a-f]{16})$/;
const THINKING_TYPES = new Set(["thinking", "redacted_thinking"]);
// Every scan below is indexOf-based and linear: a regex with a lazy body inside
// a repeated group backtracks exponentially on a run of these blocks, and a
// decode that outlives the hook's 10 s is killed.
const HOOK_OPEN = "<plugin-hook-context>";
const HOOK_CLOSE = "</plugin-hook-context>";
const REMINDER_OPEN = "<system-reminder";
const REMINDER_CLOSE = "</system-reminder>";
const CONTEXT_OPEN = "<openviking-context";
const CONTEXT_CLOSE = "</openviking-context>";

function skipSpace(text, at) {
  while (at < text.length && /\s/.test(text[at])) at++;
  return at;
}

/** Whether `text` has the tag `name` opening at `at` (`<name>` or `<name attr…>`). */
function opensTag(text, at, name) {
  return text.startsWith(name, at) && /[\s>]/.test(text[at + name.length] ?? "");
}

/**
 * The index just past the `</plugin-hook-context>` that closes the wrapper
 * opened at `at`: the first one at which the `<openviking-context>` tags seen
 * so far are balanced, else the first one; -1 when there is none.
 */
function hookContextEnd(text, at) {
  let depth = 0;
  let first = -1;
  for (let i = text.indexOf("<", at + HOOK_OPEN.length); i >= 0; i = text.indexOf("<", i + 1)) {
    if (text.startsWith(HOOK_CLOSE, i)) {
      if (depth === 0) return i + HOOK_CLOSE.length;
      if (first < 0) first = i + HOOK_CLOSE.length;
    } else if (text.startsWith(CONTEXT_CLOSE, i)) {
      depth = Math.max(0, depth - 1);
    } else if (opensTag(text, i, CONTEXT_OPEN)) {
      depth++;
    }
  }
  return first;
}

function contentBlocks(record) {
  const content = record?.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter((block) => block && typeof block === "object") : [];
}

const isText = (block) => block.type === "text" && typeof block.text === "string";

/** A text block that carries a non-text assistant block as JSON, here thinking. */
function isThinking(block) {
  const text = block.text.trim();
  if (!text.startsWith("{")) return false;
  try {
    const value = JSON.parse(text);
    return Boolean(value) && typeof value === "object" && THINKING_TYPES.has(value.type);
  } catch {
    return false;
  }
}

/** The prompt without the hook context MiniMax Code put ahead of it. */
export function stripLeadingHookContext(text) {
  const value = String(text);
  // The host's reminders stay; the shared sanitizer removes them.
  let at = skipSpace(value, 0);
  while (opensTag(value, at, REMINDER_OPEN)) {
    const close = value.indexOf(REMINDER_CLOSE, at);
    if (close < 0) return value;
    at = skipSpace(value, close + REMINDER_CLOSE.length);
  }
  if (!value.startsWith(HOOK_OPEN, at)) return value;
  const end = hookContextEnd(value, at);
  return end < 0 ? value : value.slice(0, at) + value.slice(skipSpace(value, end));
}

/** Whether `text`, trimmed, is hook context from its first character to its last. */
function isWholeHookContext(text) {
  const trimmed = text.trim();
  return trimmed.startsWith(HOOK_OPEN) && trimmed.endsWith(HOOK_CLOSE);
}

/** The guard's notice, as `body` holds it: plain, or JSON-escaped inside a program's output. */
function isGuardNotice(body) {
  let value = body;
  try {
    value = JSON.parse(`"${body}"`);
  } catch {
    // Not JSON-escaped: the body as it is.
  }
  const trimmed = value.trim();
  return trimmed.startsWith(GUARD_NOTICE_PREFIX) && trimmed.endsWith(GUARD_NOTICE_SUFFIX);
}

/**
 * A tool result's text without the guard's notice: the copies PTC puts at its
 * head, and each `<plugin-hook-context>` block holding one, with the blank line
 * before it (`\n\n`, or `\\n\\n` inside JSON). Every other byte stays.
 */
function withoutGuardNotices(text) {
  let rest = text;
  while (rest.startsWith(GUARD_NOTICE_PREFIX)) {
    const end = rest.indexOf(GUARD_NOTICE_SUFFIX);
    if (end < 0) break;
    rest = rest.slice(end + GUARD_NOTICE_SUFFIX.length).replace(/^\r?\n/, "");
  }
  let out = "";
  let from = 0;
  for (let open = rest.indexOf(HOOK_OPEN); open >= 0; open = rest.indexOf(HOOK_OPEN, from)) {
    const close = rest.indexOf(HOOK_CLOSE, open + HOOK_OPEN.length);
    if (close < 0) break;
    const end = close + HOOK_CLOSE.length;
    if (isGuardNotice(rest.slice(open + HOOK_OPEN.length, close))) {
      let head = rest.slice(from, open);
      for (const gap of ["\n\n", "\\n\\n"]) {
        if (head.endsWith(gap)) {
          head = head.slice(0, -gap.length);
          break;
        }
      }
      out += head;
    } else {
      out += rest.slice(from, end);
    }
    from = end;
  }
  return out + rest.slice(from);
}

function resultOutput(content) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  return blocks
    .filter((block) => block && isText(block) && !isWholeHookContext(block.text))
    .map((block) => withoutGuardNotices(block.text))
    .join("\n");
}

/** The turn id each record gets: its stable hash, made unique within the file. */
function turnIds(records) {
  const seen = new Map();
  return records.map((record, index) => {
    const uuid = typeof record.uuid === "string" ? record.uuid : "";
    const base = PROJECTION_UUID.exec(uuid)?.[1]
      || uuid
      || (record.timestamp ? `${record.type}@${record.timestamp}` : `record-${index}`);
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}.${count}`;
  });
}

function recordTurn(record, turnId) {
  const blocks = contentBlocks(record);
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

/** Every conversation turn of a transcript, oldest first. */
export function extractMcodeTurns(records) {
  const ids = turnIds(records);
  return records.map((record, index) => recordTurn(record, ids[index])).filter(Boolean);
}

/** @param {import("../../lib/flow/host.d.mts").DecodeInput} input */
export function decode({ text, cursor }) {
  return resumeTurns(extractMcodeTurns(parseJsonl(text)), cursor);
}
