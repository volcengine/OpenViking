import assert from "node:assert/strict";
import test from "node:test";
import host from "./host.mjs";
import { decode } from "./decode.mjs";
import { turnMessages } from "./shared/flow/capture.mjs";

test("host preserves native session and scopes reads without directory inference", () => {
  assert.equal(host.sessionPrefix, "");
  assert.equal(host.facts.peer, "counterpart");
  assert.equal(host.canDetach, undefined);
  const payload = { session_id: "native/id", sender: "telegram.alice", recall_scope: "peer", query: "tea" };
  const read = host.read("prompt", payload);
  assert.equal(read.session, "native/id");
  assert.equal(read.cwd, null);
  assert.equal(read.peer, "telegram.alice");
  assert.equal(host.read("prompt", { ...payload, recall_scope: "shared" }).peer, "");
  assert.equal(host.read("prompt", { ...payload, recall_scope: undefined }).peer, "");
  assert.equal(host.read("start", { ...payload, resumed: "compact" }).resumed, "compact");
});

test("non-primary contexts keep recall but skip every write boundary", () => {
  for (const agent_context of ["cron", "subagent", "flush"]) {
    assert.equal(host.read("prompt", { agent_context }).skip, "");
    for (const event of ["turnEnd", "compactSoon", "end"]) {
      assert.equal(host.read(event, { agent_context }).skip, agent_context);
    }
  }
});

test("OpenAI tools and individual group senders survive decoding and capture", () => {
  const payload = { agent: "assistant-peer", sender: "telegram.alice", message_start: 4, messages: [
    { role: "user", content: "Alice prefers tea" },
    { role: "user", content: "Bob prefers coffee", sender_peer: "telegram.bob" },
    { role: "assistant", content: "Checking", tool_calls: [{ id: "c1", type: "function", function: { name: "mcp__openviking__search", arguments: '{"query":"tea"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "Tea details" },
    { role: "assistant", content: "I found your preference" },
  ] };
  const decoded = decode({ payload });
  assert.deepEqual(decoded.turns.map(turn => turn.peer), ["telegram.alice", "telegram.bob", "assistant-peer", undefined, "assistant-peer"]);
  assert.deepEqual(decoded.turns.map(turn => turn.turnId), ["4", "5", "6", "7", "8"]);
  const messages = turnMessages(decoded, { captureToolResults: true, captureAssistantTurns: true });
  assert.ok(messages.filter(Boolean).some(message => message.parts.some(part => part.type === "tool" && part.tool_name === "mcp__openviking__search")));
  assert.equal(decode({ payload, cursor: decoded.cursorAfter(5) }).turns.length, 0);
});

test("identical text at distinct transcript positions is not lost; CLI peers stay empty", () => {
  const payload = { messages: [{ role: "user", content: "again" }, { role: "assistant", content: "ok" }], message_start: 0 };
  const first = decode({ payload });
  const second = decode({ payload: { ...payload, message_start: 2 }, cursor: first.cursorAfter(2) });
  assert.equal(second.turns.length, 2);
  assert.ok(second.turns.every(turn => !turn.peer));
});

test("mixed Hermes turns retain inline user images only on opt-in", () => {
  const url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lxoAAAAASUVORK5CYII=";
  const image = { type: "image_url", image_url: { url } };
  const text = { type: "text", text: "caption" };
  const payload = { message_start: 1, messages: [{ role: "user", content: [image, text] }] };
  const decoded = decode({ payload });
  assert.deepEqual(turnMessages(decoded, {})[0].parts, [text]);
  assert.deepEqual(turnMessages(decoded, { captureImages: true })[0].parts, [image, text]);
  assert.equal(decode({ payload, cursor: decoded.cursorAfter(1) }).turns.length, 0);
});
