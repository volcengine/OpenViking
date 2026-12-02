import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCopilotTurns,
  collectToolNames,
  planCopilotCapture,
  readCopilotEvents,
  trimCapturedIds,
} from "../hosts/copilot-turns.mjs";

const user = (content, id = "u1") => ({
  type: "user.message",
  data: { content, transformedContent: `${content}\n<system_reminder>injected</system_reminder>` },
  id,
  timestamp: "2026-12-02T04:00:00.000Z",
});

const assistant = (content, toolRequests = [], id = "a1") => ({
  type: "assistant.message",
  data: { content, toolRequests },
  id,
  timestamp: "2026-12-02T04:00:01.000Z",
});

const toolDone = (toolCallId, output, id = "t1") => ({
  type: "tool.execution_complete",
  data: { toolCallId, success: true, result: { content: output } },
  id,
  timestamp: "2026-12-02T04:00:02.000Z",
});

const lines = (...events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";

test("Copilot transcripts capture the user's own text, not the transformed prompt", () => {
  const { events } = readCopilotEvents(lines(user("ship on Friday?")));
  const turns = buildCopilotTurns(events);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].role, "user");
  assert.deepEqual(turns[0].parts, [{ type: "text", text: "ship on Friday?" }]);
});

test("Copilot tool calls and results keep their ids, names and outputs", () => {
  const request = {
    toolCallId: "call_1",
    name: "view",
    arguments: { path: "/tmp/a.txt" },
  };
  const { events } = readCopilotEvents(lines(
    user("read it"),
    assistant("", [request], "a1"),
    toolDone("call_1", "hello ov", "t1"),
    assistant("done", [], "a2"),
  ));
  const toolNames = collectToolNames(events);
  assert.deepEqual(toolNames, { call_1: "view" });
  const turns = buildCopilotTurns(events, toolNames);

  assert.equal(turns.length, 4);
  assert.equal(turns[1].parts[0].type, "tool");
  assert.equal(turns[1].parts[0].tool_id, "call_1");
  assert.equal(turns[1].parts[0].tool_name, "view");
  assert.deepEqual(turns[1].parts[0].tool_input, { path: "/tmp/a.txt" });
  assert.equal(turns[2].parts[0].tool_status, "completed");
  assert.equal(turns[2].parts[0].tool_output, "hello ov");
  assert.equal(turns[3].parts[0].text, "done");
});

test("a failed tool completion is marked as an error", () => {
  const { events } = readCopilotEvents(lines({
    type: "tool.execution_complete",
    data: { toolCallId: "call_2", success: false, result: { content: "permission denied" } },
    id: "t2",
  }));
  const [turn] = buildCopilotTurns(events, { call_2: "bash" });
  assert.equal(turn.parts[0].tool_status, "error");
  assert.equal(turn.parts[0].tool_output, "permission denied");
  assert.equal(turn.parts[0].tool_name, "bash");
});

test("a partial last line stays for the next read, and the offset resumes there", () => {
  const complete = lines(user("one"), assistant("two"));
  const partial = '{"type":"assistant.message","data":{"content":"thr';
  const buffer = Buffer.from(complete + partial);
  const first = readCopilotEvents(buffer, 0);
  assert.equal(first.events.length, 2);
  assert.equal(first.nextOffset, Buffer.byteLength(complete));

  const second = readCopilotEvents(buffer, first.nextOffset);
  assert.equal(second.events.length, 0);
  assert.equal(second.nextOffset, first.nextOffset);
});

test("an offset past the end rereads from the start, so truncation cannot hide turns", () => {
  const buffer = Buffer.from(lines(user("one")));
  const { events } = readCopilotEvents(buffer, buffer.length + 100);
  assert.equal(events.length, 1);
});

test("capture planning dedupes by event id and keeps tool-only turns", () => {
  const { events } = readCopilotEvents(lines(
    user("read the file", "u1"),
    assistant("", [{ toolCallId: "call_1", name: "view", arguments: {} }], "a1"),
    toolDone("call_1", "out", "t1"),
  ));
  const turns = buildCopilotTurns(events, { call_1: "view" });
  const first = planCopilotCapture(turns, {}, { captureAssistantTurns: true });
  assert.equal(first.toSend.length, 3);
  assert.equal(first.toSend[1].hasText, false);

  const second = planCopilotCapture(turns, { capturedIds: first.toSend.map((item) => item.id) }, { captureAssistantTurns: true });
  assert.equal(second.toSend.length, 0);
});

test("the captured-id ledger is bounded and keeps the newest ids", () => {
  const ids = Array.from({ length: 2100 }, (_, index) => `e${index}`);
  const trimmed = trimCapturedIds(ids);
  assert.equal(trimmed.length, 2000);
  assert.equal(trimmed.at(-1), "e2099");
});
