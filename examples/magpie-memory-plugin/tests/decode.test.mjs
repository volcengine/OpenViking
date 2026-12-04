import assert from "node:assert/strict";
import test from "node:test";
import { decode, legacyHashes } from "../decode.mjs";
import { captureMessages, completedReply } from "../capture-messages.mjs";
import host from "../host.mjs";

const user = { role: "user", content: "Remember the project preference" };
const assistant = { role: "assistant", content: "I will remember the project preference" };
function exchange(protocol) {
  if (protocol === "gemini") return {
    body: { contents: [{ role: "user", parts: [{ text: user.content }] }] },
    reply: { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: assistant.content }] } }] },
    tools: [{ role: "model", parts: [{ functionCall: { name: "lookup", args: { uri: "file.md" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { result: "found" } } }] }],
  };
  if (protocol === "responses") return {
    body: { store: false, input: [user] },
    reply: { status: "completed", output: [{ role: "assistant", content: [{ type: "output_text", text: assistant.content }] }] },
    tools: [{ type: "function_call", call_id: "call-1", name: "lookup", arguments: '{"uri":"file.md"}' },
      { type: "function_call_output", call_id: "call-1", output: "found" }],
  };
  if (protocol === "anthropic") return {
    body: { messages: [user] }, reply: { stop_reason: "end_turn", content: [{ type: "text", text: assistant.content }] },
    tools: [{ role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "lookup", input: { uri: "file.md" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "found" }] }],
  };
  return { body: { messages: [user] }, reply: { choices: [{ finish_reason: "stop", message: assistant }] },
    tools: [{ role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"uri":"file.md"}' } }] },
      { role: "tool", tool_call_id: "call-1", content: "found" }],
  };
}
const key = (protocol) => protocol === "responses" ? "input" : protocol === "gemini" ? "contents" : "messages";
for (const protocol of ["chat", "anthropic", "responses", "gemini"]) {
  test(`${protocol} decoder keeps normalized payloads, stable turn IDs and a monotonic cursor`, () => {
    const payload = { ...exchange(protocol), protocol };
    const decoded = decode({ payload, cfg: { peerId: "must-be-stamped-by-flow" } });
    assert.deepEqual(decoded.turns.map((turn) => turn.role), ["user", "assistant"]);
    assert.ok(decoded.turns.every((turn) => /^magpie:[a-f0-9]{64}$/.test(turn.turnId) && turn.payload && !turn.payload.parts && !turn.payload.peer_id));
    const partial = decode({ payload, cursor: decoded.cursorAfter(1) });
    assert.equal(partial.turns.length, 1); assert.equal(partial.turns[0].turnId, decoded.turns[1].turnId);
    assert.deepEqual(partial.cursorAfter(1), decoded.cursorAfter(2));
    assert.equal(decode({ payload, cursor: decoded.cursorAfter(2) }).turns.length, 0);
  });
  test(`${protocol} tool calls and results remain paired; orphans are rejected`, () => {
    const payload = { ...exchange(protocol), protocol };
    payload.body[key(protocol)].push(...payload.tools);
    const decoded = decode({ payload });
    assert.equal(decoded.turns.length, 4);
    const call = decoded.turns[1].payload.content[0], result = decoded.turns[2].payload.content[0];
    assert.equal(call.type, "tool_use"); assert.equal(result.type, "tool_result"); assert.equal(call.id, result.tool_use_id);
    assert.equal(decoded.toolNames[call.id], "lookup");
    for (const orphan of payload.tools) assert.equal(captureMessages([orphan], protocol), null);
    const orphaned = structuredClone(payload); orphaned.body[key(protocol)].splice(1, 1);
    assert.equal(decode({ payload: orphaned }).turns.length, 0);
  });
  test(`${protocol} catches up only completed historical exchanges`, () => {
    const payload = { ...exchange(protocol), protocol };
    const final = completedReply(payload.reply, protocol);
    assert.equal(decode({ payload: { body: payload.body, protocol } }).turns.length, 0);
    const next = structuredClone(payload.body); next[key(protocol)].push(...final, next[key(protocol)][0]);
    assert.equal(decode({ payload: { body: next, protocol } }).turns.length, 2);
    assert.equal(decode({ payload: { ...payload, reply: {} } }).turns.length, 0);
  });
  test(`${protocol} legacy prefix migrates without replaying delivered messages`, () => {
    const payload = { ...exchange(protocol), protocol }, cfg = { peerId: "configured-peer", captureMode: "always" };
    const messages = captureMessages([...payload.body[key(protocol)], ...completedReply(payload.reply, protocol)], protocol);
    const hashes = legacyHashes(messages, cfg);
    const adopted = decode({ payload, cfg, cursor: { legacyHashes: hashes } });
    assert.equal(adopted.turns.length, 0); assert.equal(adopted.cursorAfter(0).hashes.length, 2);
    const partial = decode({ payload, cfg, cursor: { legacyHashes: hashes.slice(0, 1) } });
    assert.equal(partial.turns.length, 1);
    const rejected = decode({ payload, cfg, cursor: { legacyHashes: ["a".repeat(64)] } });
    assert.equal(rejected.turns.length, 0); assert.deepEqual(rejected.cursorAfter(0), { legacyHashes: ["a".repeat(64)] });
  });
}

test("decoder excludes historical title exchanges while keeping adjacent user exchanges", () => {
  const title = "<session>Project session</session>\n\nWrite the title in the predominant language of the session — a stray word or code token in another language doesn't change it, and neither does the English of these instructions.";
  const payload = { protocol: "chat", body: { messages: [user, assistant, { role: "user", content: title }, { role: "assistant", content: '{"title":"Project"}' }, { role: "user", content: "Next question" }] }, reply: exchange("chat").reply };
  const decoded = decode({ payload });
  assert.equal(decoded.turns.length, 4); assert.doesNotMatch(JSON.stringify(decoded.turns), /predominant|title/);
});

test("ambiguous Gemini calls without IDs and legacy Chat function calls are rejected", () => {
  assert.equal(captureMessages([{ role: "model", parts: [{ functionCall: { name: "lookup" } }, { functionCall: { name: "lookup" } }] }], "gemini"), null);
  assert.equal(captureMessages([{ role: "assistant", function_call: { name: "lookup", arguments: "{}" } }], "chat"), null);
});

test("the host keys flow state by conversation scope and keeps absent cwd explicit", () => {
  const payload = { scope: "conversation-scope", query: "question", anchor: "anchor" };
  assert.deepEqual(host.read("prompt", payload), { sessionId: "conversation-scope", session: "magpie-conversation-scope", cwd: null, signal: undefined, skip: undefined, prompt: "question", eventId: "anchor", defer: false, legacy: undefined });
  assert.equal(host.read("open", payload).defer, true);
  assert.equal(host.minRequestMs, 100);
  const signal = new AbortController().signal;
  assert.equal(host.read("reply", { ...payload, signal }).signal, signal);
});


test("legacy migration maps delivered hashes past payloads the old capture filtered out", () => {
  const history = [user, { role: "assistant", content: "" }, assistant];
  const cfg = { captureMode: "always" };
  const delivered = legacyHashes(history, cfg);
  assert.equal(delivered.length, 2);
  const payload = { protocol: "chat", body: { messages: [...history, { role: "user", content: "Next question" }] }, reply: exchange("chat").reply };
  const decoded = decode({ payload, cfg, cursor: { legacyHashes: delivered } });
  assert.deepEqual(decoded.turns.map((turn) => turn.payload.content), ["Next question", assistant.content]);
  assert.equal(decoded.cursorAfter(2).hashes.length, 5);
});

test("Anthropic cache marker movement does not rewrite the captured prefix", () => {
  const initial = {
    protocol: "anthropic",
    body: { messages: [{ role: "user", content: [{ type: "text", text: user.content, cache_control: { type: "ephemeral" } }] }] },
    reply: { stop_reason: "end_turn", content: [{ type: "text", text: assistant.content }] },
  };
  const first = decode({ payload: initial });
  assert.equal(first.turns.length, 2);
  const next = {
    protocol: "anthropic",
    body: { messages: [user, { role: "assistant", content: initial.reply.content },
      { role: "user", content: [{ type: "text", text: "Next preference", cache_control: { type: "ephemeral", ttl: "1h" } }] }] },
    reply: { stop_reason: "end_turn", content: [{ type: "text", text: "Next answer" }] },
  };
  const captured = decode({ payload: next, cursor: first.cursorAfter(2) });
  assert.equal(captured.turns.length, 2);
  assert.match(JSON.stringify(captured.turns), /Next preference/);
  assert.doesNotMatch(JSON.stringify(captured.turns), /Remember the project preference/);
  assert.equal(captured.cursorAfter(2).hashes.length, 4);
});
