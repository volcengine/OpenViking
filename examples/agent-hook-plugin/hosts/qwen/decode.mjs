/**
 * Decode Qwen Code's chat recording into stable incremental user/assistant turns.
 *
 * The recording (hosts/qwen/DESIGN.md §8) is
 * `$QWEN_HOME/projects/<cwd>/chats/<sessionId>.jsonl`, one record per line,
 * each with a uuid, a `type` and, for the conversation, a Gemini `Content` as
 * `message`. Three types are the conversation:
 *
 * - `user`: `systemPayload.displayText` is what the user typed. `message.parts`
 *   also holds what the hooks answered (`<qwen:user-prompt-submit-context>`),
 *   so the parts are read only when there is no displayText. Prompts a runtime
 *   wrote (a `provenance` other than `real_user`) are not the user's.
 * - `assistant`: text parts, then one `functionCall` per tool call. Thought
 *   parts are the model's reasoning and are left out, as is the
 *   `(empty content)` placeholder Qwen records for a round with no text.
 * - `tool_result`: one `functionResponse` per part, an assistant turn of its
 *   own named after the call it answers; `response.output` or `response.error`.
 *
 * `system` records (telemetry, snapshots, slash commands) are skipped. A
 * subagent writes to a file of its own under `subagents/`.
 *
 * A turn's id is its record's uuid: the file is append-only across resume and
 * compression, so the uuid is a durable cursor.
 */

import { sanitizeCapturedText } from "../../lib/capture-utils.mjs";
import { parseJsonl, resumeTurns, turnsFromBlocks } from "../../lib/flow/turns.mjs";

const HOOK_CONTEXT = /^<qwen:[\w-]+>[\s\S]*<\/qwen:[\w-]+>$/;
// What Qwen records for a tool-result round that produced no text.
const EMPTY_PLACEHOLDER = "(empty content)";

const parts = (record) => (Array.isArray(record.message?.parts) ? record.message.parts : []);

function promptOf(record) {
  const shown = record.systemPayload?.displayText;
  const said = typeof shown === "string"
    ? shown
    : parts(record)
      .filter((part) => typeof part?.text === "string" && !HOOK_CONTEXT.test(part.text.trim()))
      .map((part) => part.text)
      .join("\n");
  return sanitizeCapturedText(said);
}

function toolResult(response, record) {
  const value = response.response ?? {};
  const output = value.output ?? value.error ?? "";
  return {
    type: "tool_result",
    tool_use_id: response.id,
    content: typeof output === "string" ? output : JSON.stringify(output),
    is_error: value.error !== undefined || record.toolCallResult?.status === "error",
  };
}

export function extractQwenTurns(records) {
  const collected = [];
  const createdAt = new Map();
  const open = (role, record, blocks) => {
    if (blocks.length === 0) return;
    collected.push({ role, recordIndex: record.uuid, blocks });
    if (typeof record.timestamp === "string") createdAt.set(record.uuid, record.timestamp);
  };

  for (const record of records) {
    if (!record.uuid) continue;
    if (record.type === "user") {
      if (record.provenance && record.provenance !== "real_user") continue;
      const said = promptOf(record);
      open("user", record, said ? [{ type: "text", text: said }] : []);
    } else if (record.type === "assistant") {
      const blocks = [];
      for (const part of parts(record)) {
        if (typeof part?.text === "string" && !part.thought && part.text.trim() && part.text.trim() !== EMPTY_PLACEHOLDER) {
          blocks.push({ type: "text", text: part.text.trim() });
        } else if (part?.functionCall?.id) {
          const { id, name, args } = part.functionCall;
          blocks.push({ type: "tool_use", id, name, input: args ?? {} });
        }
      }
      open("assistant", record, blocks);
    } else if (record.type === "tool_result") {
      const blocks = parts(record)
        .filter((part) => part?.functionResponse?.id)
        .map((part) => toolResult(part.functionResponse, record));
      open("assistant", record, blocks);
    }
  }
  return turnsFromBlocks(collected).map((turn) => (
    createdAt.has(turn.turnId) ? { ...turn, createdAt: createdAt.get(turn.turnId) } : turn
  ));
}

/** @param {import("../../lib/flow/host.d.mts").DecodeInput} input */
export function decode({ text: transcript, cursor }) {
  return resumeTurns(extractQwenTurns(parseJsonl(transcript)), cursor);
}
