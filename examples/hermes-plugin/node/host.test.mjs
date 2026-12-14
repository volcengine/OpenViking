import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import host from "./host.mjs";
import { decode } from "./decode.mjs";
import { turnMessages } from "./shared/flow/capture.mjs";
import { sendSessionMessages } from "./shared/batch-send.mjs";
import { replayPending } from "./shared/pending-queue.mjs";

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

test("self-only capture provisions the session before offline replay and keeps sender attribution", async (t) => {
  const pendingDir = await mkdtemp(join(tmpdir(), "ov-hermes-self-only-"));
  t.after(() => rm(pendingDir, { recursive: true, force: true }));
  const payload = { session_id: "shared/room", self_only_session_namespace: "personal", sender: "telegram.alice",
    messages: [{ role: "user", content: "I prefer tea" }] };
  const session = host.read("turnEnd", payload).session;
  const otherSession = host.read("turnEnd", { ...payload, self_only_session_namespace: "work" }).session;
  assert.notEqual(session, otherSession);
  assert.notEqual(host.read("turnEnd", payload).sessionId,
    host.read("turnEnd", { ...payload, session_id: "shared-room" }).sessionId);
  assert.equal(session, host.read("start", payload).session);
  assert.equal(session, host.read("prompt", payload).session);
  const messages = turnMessages(decode({ payload }), {}).filter(Boolean);
  const written = [];
  const sessionPath = `/api/v1/sessions/${session}`;
  let policy;
  let offline = true;
  const fetchJSON = host.wrapFetch(async (path, init = {}) => {
    if (offline) return { ok: false, status: 503 };
    if (path === sessionPath) return policy
      ? { ok: true, result: { memory_policy: policy } }
      : { ok: false, status: 404 };
    const body = JSON.parse(init.body);
    if (path === "/api/v1/sessions") {
      assert.equal(body.session_id, session);
      policy = body.memory_policy;
      // A different writer created the session while this one was provisioning it.
      return { ok: false, status: 409, error: { code: "ALREADY_EXISTS" } };
    }
    assert.equal(path, `${sessionPath}/messages`);
    assert.deepEqual(policy, { self: { enabled: true }, peer: { enabled: false } });
    written.push(body);
    return { ok: true };
  }, payload, () => {});
  assert.equal((await sendSessionMessages(fetchJSON, session, messages, { enqueueOnRetryable: true, pendingDir })).queued, 1);
  offline = false;
  assert.equal((await replayPending(fetchJSON, () => {}, { pendingDir })).replayed, 1);
  assert.equal(written[0].peer_id, "telegram.alice");
  policy = { self: { enabled: true }, peer: { enabled: true } };
  assert.equal((await fetchJSON(`${sessionPath}/messages`, { method: "POST", body: JSON.stringify(messages[0]) })).status, 409);
  assert.equal(written.length, 1);
});
