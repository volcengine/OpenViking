/**
 * Decode Copilot CLI's `events.jsonl` into stable incremental user/assistant turns.
 *
 * The session log (hosts/copilot/DESIGN.md §8) is one typed event per line;
 * three types are the conversation:
 *
 * - `user.message`: `data.content` is what the user typed. `transformedContent`
 *   is what the model saw, with the datetime and the `<system_reminder>` this
 *   plugin's recall is appended as, so it is never read.
 * - `assistant.message`: the text, then one tool call per `toolRequests` entry.
 *   An MCP call names its server and tool, and goes out as
 *   `mcp__<server>__<tool>` so the server knows its own tools.
 * - `tool.execution_complete`: a call's result, an assistant turn of its own,
 *   named after the call it answers. `result.content` is what the model read
 *   (`detailedContent` is a display diff); a denied or failed call has only
 *   `error.message`.
 *
 * A subagent's events are written to the same file with a top-level `agentId`
 * and are skipped, as are session, hook, usage and turn-marker events.
 *
 * A turn's id is the uuid `id` of its one event: `data.turnId` restarts at "0"
 * with every prompt, and the file is append-only across resume and compaction,
 * so the uuid is a durable cursor. A turn is one event and never grows once
 * read: the cursor does not go back to an id it has passed, so a result added
 * to its call's turn would be lost to a capture that read the call alone.
 */

import { parseJsonl, resumeTurns, turnsFromBlocks } from "../../lib/flow/turns.mjs";

const text = (value) => (typeof value === "string" ? value.trim() : "");

function toolUse(request) {
  const { mcpServerName: server, mcpToolName: tool } = request;
  return {
    type: "tool_use",
    id: request.toolCallId,
    name: server && tool ? `mcp__${server}__${tool}` : request.name,
    input: request.arguments ?? {},
  };
}

function toolResult(data) {
  const output = typeof data.result?.content === "string" ? data.result.content : data.error?.message ?? "";
  return { type: "tool_result", tool_use_id: data.toolCallId, content: output, is_error: data.success === false };
}

export function extractCopilotTurns(records) {
  const collected = [];
  const createdAt = new Map();
  let current = null;
  const open = (role, record) => {
    current = { role, recordIndex: record.id, blocks: [] };
    collected.push(current);
    if (typeof record.timestamp === "string") createdAt.set(record.id, record.timestamp);
  };

  for (const record of records) {
    if (!record.id || record.agentId) continue;
    const data = record.data || {};
    if (record.type === "user.message") {
      const said = text(data.content);
      if (!said) continue;
      open("user", record);
      current.blocks.push({ type: "text", text: said });
    } else if (record.type === "assistant.message") {
      const blocks = text(data.content) ? [{ type: "text", text: text(data.content) }] : [];
      for (const request of Array.isArray(data.toolRequests) ? data.toolRequests : []) {
        if (request?.toolCallId) blocks.push(toolUse(request));
      }
      if (blocks.length === 0) continue;
      open("assistant", record);
      current.blocks.push(...blocks);
    } else if (record.type === "tool.execution_complete" && data.toolCallId) {
      open("assistant", record);
      current.blocks.push(toolResult(data));
    }
  }
  return turnsFromBlocks(collected).map((turn) => (
    createdAt.has(turn.turnId) ? { ...turn, createdAt: createdAt.get(turn.turnId) } : turn
  ));
}

/** @param {import("../../lib/flow/host.d.mts").DecodeInput} input */
export function decode({ text: transcript, cursor }) {
  return resumeTurns(extractCopilotTurns(parseJsonl(transcript)), cursor);
}
