import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  bucketChildForPeer,
  peerBucketMemoryPolicy,
  projectBucketList,
  validateProjectPeerRouting,
  wrapDecodeForBucket,
} from "../project-peer.mjs";
import { ensurePeerBucketSession, runProjectBucketCapture } from "../bucket-capture.mjs";
import { captureFlowConfig } from "../runtime.mjs";
import { decode } from "../decode.mjs";
import host from "../host.mjs";
import { nativeSessionId } from "../shared/flow/tool.mjs";
import { readHookState, writeHookState } from "../shared/agent-hook-runtime.mjs";

const routing = (extra = {}) => validateProjectPeerRouting({
  enabled: true,
  projects: [
    { peerId: "proj-a", roots: ["E:/work/projA"] },
    { peerId: "proj-b", roots: ["E:/work/projB"] },
  ],
  ...extra,
});

test("bucket pure helpers produce safe child keys, memory policies and exact prefix cursors", () => {
  assert.equal(bucketChildForPeer("proj-a"), "ppr-proj-a");
  assert.equal(bucketChildForPeer(""), "ppr-global");
  assert.equal(bucketChildForPeer("a@b"), "ppr-a-b");
  assert.deepEqual(projectBucketList(routing()), ["proj-a", "proj-b", ""]);
  assert.deepEqual(projectBucketList(routing({ fallback: "misc" })), ["proj-a", "proj-b", "misc", ""]);
  assert.deepEqual(peerBucketMemoryPolicy("proj-a"), { self: { enabled: false }, peer: { enabled: true } });
  assert.deepEqual(peerBucketMemoryPolicy(""), { self: { enabled: true }, peer: { enabled: false } });

  // Simulate base decode with 5 new turns: A, G, B, A, G
  const baseTurns = [
    { role: "user", peer: "proj-a", payload: { tag: "t0" } },
    { role: "user", payload: { tag: "t1" } },
    { role: "user", peer: "proj-b", payload: { tag: "t2" } },
    { role: "user", peer: "proj-a", payload: { tag: "t3" } },
    { role: "user", payload: { tag: "t4" } },
  ];
  const baseDecode = () => ({
    turns: baseTurns,
    toolNames: {},
    cursorAfter: (globalCount) => ({ hashes: Array.from({ length: globalCount }, (_, i) => `h${i}`) }),
  });

  const wrapA = wrapDecodeForBucket(baseDecode, "proj-a");
  const dA = wrapA({});
  assert.deepEqual(dA.turns.map((t) => t.payload.tag), ["t0", "t3"]);
  assert.deepEqual(dA.cursorAfter(0).hashes, []);

  const wrapG = wrapDecodeForBucket(baseDecode, "");
  const dG = wrapG({});
  assert.deepEqual(dG.turns.map((t) => t.payload.tag), ["t1", "t4"]);

  const wrapB = wrapDecodeForBucket(baseDecode, "proj-none");
  assert.deepEqual(wrapB({}).turns, []);
  assert.deepEqual(wrapB({}).cursorAfter(5).hashes, []);
});

test("wrapDecodeForBucket exact cursor lengths for interleaved turns", () => {
  const baseTurns = [
    { role: "user", peer: "proj-a", payload: { tag: "t0" } },
    { role: "user", payload: { tag: "t1" } },
    { role: "user", peer: "proj-b", payload: { tag: "t2" } },
    { role: "user", peer: "proj-a", payload: { tag: "t3" } },
    { role: "user", payload: { tag: "t4" } },
  ];
  const baseDecode = () => ({ turns: baseTurns, cursorAfter: (n) => ({ hashes: Array.from({ length: n }, (_, i) => `h${i}`) }) });
  const dA = wrapDecodeForBucket(baseDecode, "proj-a")({});
  assert.equal(dA.cursorAfter(1).hashes.length, 1); // t0 is index 0 -> global count 1
  assert.equal(dA.cursorAfter(2).hashes.length, 4); // t3 is index 3 -> global count 4
  const dG = wrapDecodeForBucket(baseDecode, "")({});
  assert.equal(dG.cursorAfter(1).hashes.length, 2); // t1 index 1 -> count 2
  assert.equal(dG.cursorAfter(2).hashes.length, 5); // t4 index 4 -> count 5
});

function mockHttpResponse(status, result) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => (status >= 200 && status < 300 ? { status: "ok", result } : { status: "error", error: { message: "mock error" } }),
  };
}

function installMockOv(t, { failCreateFor = () => false } = {}) {
  const sessions = new Map();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method || "GET", path: parsed.pathname, body });
    if (parsed.pathname === "/api/v1/sessions" && (init.method || "GET") === "POST") {
      const sid = body.session_id;
      if (failCreateFor(sid, body)) return mockHttpResponse(500, null);
      if (sessions.has(sid)) return mockHttpResponse(409, null);
      sessions.set(sid, { memoryPolicy: body.memory_policy || null, autoCommitPolicy: body.auto_commit_policy || null, messages: [] });
      return mockHttpResponse(200, { session_id: sid });
    }
    const m = parsed.pathname.match(/^\/api\/v1\/sessions\/([^/]+)(?:\/(.*))?$/);
    if (m) {
      const sid = decodeURIComponent(m[1]);
      const sub = m[2] || "";
      const sess = sessions.get(sid);
      if (!sess) return mockHttpResponse(404, null);
      if (sub === "config" && init.method === "PATCH") {
        if (body?.auto_commit_policy) sess.autoCommitPolicy = body.auto_commit_policy;
        return mockHttpResponse(200, {});
      }
      if (sub === "messages/batch" && init.method === "POST") {
        sess.messages.push(...body.messages);
        return mockHttpResponse(200, { session_id: sid, added: body.messages.length });
      }
      if (sub === "commit" && init.method === "POST") {
        return mockHttpResponse(200, { session_id: sid, status: "accepted", task_id: "t-1" });
      }
    }
    return mockHttpResponse(200, {});
  });
  return { sessions, calls };
}

function makeCfg(tmpDir, r) {
  const base = captureFlowConfig({
    enabled: true,
    autoCapture: true,
    captureMode: "always",
    baseUrl: "http://ov-mock.local:1933",
    apiKey: "test-key",
    account: "default",
    user: "default",
    timeoutMs: 2000,
    captureTimeoutMs: 2000,
    commitTokenThreshold: 100000,
    projectPeerRouting: r,
    dataDir: tmpDir,
  }, "scope");
  return {
    ...base,
    hookStateDir: join(tmpDir, "hook-state"),
    pendingDir: join(tmpDir, "pending"),
    stateDir: join(tmpDir, "state"),
  };
}

const toolCall = (p, id) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: p }) } }] });

function turn1() {
  return {
    msgs: [
      { role: "user", content: "read A" },
      toolCall("E:/work/projA/a.ts", "c1"),
      { role: "tool", tool_call_id: "c1", content: "body of A" },
    ],
    reply: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "A reply" } }] },
  };
}
function turn2() {
  return {
    msgs: [
      { role: "user", content: "now read B" },
      toolCall("E:/work/projB/b.ts", "c2"),
      { role: "tool", tool_call_id: "c2", content: "body of B" },
    ],
    reply: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "B reply" } }] },
  };
}
function bareTurn() {
  return {
    msgs: [{ role: "user", content: "confirm without any path" }],
    reply: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "bare answer" } }] },
  };
}

test("runProjectBucketCapture routes A then B then sticky-B across turns into isolated sessions with zero cross-talk (mock OV only)", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-bucket-it-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mock = installMockOv(t);
  const cfg = makeCfg(tmp, routing());
  const scope = "scope-it-1";
  const t1 = turn1();
  const p1 = { scope, protocol: "chat", cwd: "E:/cwd", body: { messages: t1.msgs }, reply: t1.reply };

  const s1 = await runProjectBucketCapture({ host, stageEvent: "reply", payload: p1, cfg });
  assert.equal(s1.buckets.length, 1);
  assert.equal(s1.buckets[0].peer, "proj-a");
  const sidA = s1.buckets[0].sessionId;
  assert.ok(mock.sessions.get(sidA), "proj-a session created");
  assert.deepEqual(mock.sessions.get(sidA).memoryPolicy, { self: { enabled: false }, peer: { enabled: true } });
  assert.equal(mock.sessions.get(sidA).messages.length, 4);
  assert.ok(mock.sessions.get(sidA).messages.every((m) => m.peer_id === "proj-a"));
  assert.equal(mock.sessions.size, 1, "no empty sessions created for other buckets");

  // Replay identical payload -> 0 new messages (cursor persisted by flow).
  await runProjectBucketCapture({ host, stageEvent: "reply", payload: p1, cfg });
  assert.equal(mock.sessions.get(sidA).messages.length, 4);

  // Turn 2 cumulative chat -> proj-b
  const t2 = turn2();
  const msgs2 = [...t1.msgs, t1.reply.choices[0].message, ...t2.msgs];
  const p2 = { scope, protocol: "chat", cwd: "E:/cwd", body: { messages: msgs2 }, reply: t2.reply };
  const s2 = await runProjectBucketCapture({ host, stageEvent: "reply", payload: p2, cfg });
  assert.equal(s2.buckets.length, 1);
  assert.equal(s2.buckets[0].peer, "proj-b");
  const sidB = s2.buckets[0].sessionId;
  assert.notEqual(sidA, sidB);
  assert.equal(mock.sessions.get(sidA).messages.length, 4, "proj-a session untouched by B turn");
  assert.equal(mock.sessions.get(sidB).messages.length, 4);
  assert.ok(mock.sessions.get(sidB).messages.every((m) => m.peer_id === "proj-b"));
  assert.deepEqual(mock.sessions.get(sidB).memoryPolicy, { self: { enabled: false }, peer: { enabled: true } });

  // Turn 3 bare follow-up (no path) -> sticky inherits proj-b even though launch cwd is E:/cwd (not a project root).
  const t3 = bareTurn();
  const msgs3 = [...msgs2, t2.reply.choices[0].message, ...t3.msgs];
  const p3 = { scope, protocol: "chat", cwd: "E:/cwd", body: { messages: msgs3 }, reply: t3.reply };
  const s3 = await runProjectBucketCapture({ host, stageEvent: "reply", payload: p3, cfg });
  assert.equal(s3.buckets[0].peer, "proj-b");
  assert.equal(mock.sessions.get(sidB).messages.length, 6);
  assert.equal(mock.sessions.get(sidA).messages.length, 4);
  assert.equal(mock.sessions.size, 2, "global fallback session never created");
});

test("interleaved A + global fallback turns in one batch are partitioned without loss or duplication", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-bucket-mix-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mock = installMockOv(t);
  // sticky: false so unrouted turn falls back to global ("") deterministically.
  const cfg = makeCfg(tmp, routing({ sticky: false, fallback: "global" }));
  const scope = "scope-mix-1";

  // Build an exchange A (4 turns) and an unrouted exchange U (no tool call, sticky false -> global).
  const aMsgs = turn1().msgs;
  const aReply = turn1().reply.choices[0].message;
  const uMsgs = [{ role: "user", content: "just chat about weather" }, { role: "user", content: "second unrouted bit" }];
  // Use two clean user queries: exchange A then exchange U in cumulative body.
  const uQuery = [{ role: "user", content: "unrelated weather question" }];
  const uReply = { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "sunny" } }] };
  // First capture exchange A so it settles, then send exchange A + exchange U together? We want SAME batch containing both:
  const allBodyMsgs = [...aMsgs, aReply, ...uQuery];
  const payload = { scope, protocol: "chat", cwd: "E:/cwd", body: { messages: allBodyMsgs }, reply: uReply };
  assert.ok(aMsgs && uMsgs.length > 0);

  const res = await runProjectBucketCapture({ host, stageEvent: "reply", payload, cfg });
  const byPeer = Object.fromEntries(res.buckets.map((b) => [b.peer, b]));
  assert.ok(byPeer["proj-a"], "proj-a bucket captured");
  assert.ok(byPeer[""], "global bucket captured");
  const aMsgsSent = mock.sessions.get(byPeer["proj-a"].sessionId).messages;
  const gMsgsSent = mock.sessions.get(byPeer[""].sessionId).messages;
  assert.ok(aMsgsSent.every((m) => m.peer_id === "proj-a"));
  assert.ok(gMsgsSent.every((m) => m.peer_id === undefined), "global bucket messages must not carry peer_id");
  // Global bucket got ONLY the weather exchange (user + assistant), proj-a got only A exchange (4 messages).
  assert.equal(gMsgsSent.length, 2);
  assert.equal(aMsgsSent.length, 4);
  assert.deepEqual(mock.sessions.get(byPeer[""].sessionId).memoryPolicy, { self: { enabled: true }, peer: { enabled: false } });

  // Total distinct user text queries across sessions == 2 (no duplicates, no missing).
  const userTexts = [...aMsgsSent, ...gMsgsSent].filter((m) => m.role === "user" && typeof m.parts?.[0]?.text === "string").map((m) => m.parts.map((p) => p.text || "").join(" ")).join("|");
  assert.ok(userTexts.includes("read A"));
  assert.ok(userTexts.includes("unrelated weather question"));
});

test("session ensure failure skips bucket without advancing cursor, allowing clean retry later", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-bucket-fail-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  let failA = true;
  const mock = installMockOv(t, { failCreateFor: (sid) => failA && sid.endsWith("__ppr-proj-a") });
  const cfg = makeCfg(tmp, routing());
  const t1 = turn1();
  const payload = { scope: "scope-fail-1", protocol: "chat", cwd: "E:/cwd", body: { messages: t1.msgs }, reply: t1.reply };

  const failed = await runProjectBucketCapture({ host, stageEvent: "reply", payload, cfg });
  assert.equal(failed.buckets.length, 1);
  assert.equal(failed.buckets[0].status, "session_unavailable");
  assert.equal(mock.sessions.size, 0, "no session and no messages written on ensure failure");
  assert.ok(!mock.calls.some((c) => c.path.includes("/messages/batch")));

  // Recover server -> retry delivers messages.
  failA = false;
  const retried = await runProjectBucketCapture({ host, stageEvent: "reply", payload, cfg });
  assert.equal(retried.buckets[0].status, "ok");
  const sidA = retried.buckets[0].sessionId;
  assert.equal(mock.sessions.get(sidA).messages.length, 4);
});

test("new buckets seed cursor from pre-existing main flow cursor so history is not re-captured", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ov-bucket-seed-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mock = installMockOv(t);
  const r = routing();
  const cfg = makeCfg(tmp, r);
  const t1 = turn1();
  const t2 = turn2();
  const msgs = [...t1.msgs, t1.reply.choices[0].message, ...t2.msgs];
  const scope = "scope-seed-1";
  const fullPayload = { scope, protocol: "chat", cwd: "E:/cwd", body: { messages: msgs }, reply: t2.reply };

  // Simulate pre-routing main flow having already captured t1 (4 canonical messages).
  const preDecoded = decode({ payload: { ...fullPayload, body: { messages: t1.msgs }, reply: t1.reply }, cursor: {}, cfg });
  assert.ok(preDecoded.cursorAfter(preDecoded.turns.length).hashes.length === 4);
  const nativeId = nativeSessionId(host, "reply", fullPayload, host.read("reply", fullPayload));
  await writeHookState(host.id, nativeId, { cursor: preDecoded.cursorAfter(preDecoded.turns.length) }, cfg);

  const res = await runProjectBucketCapture({ host, stageEvent: "reply", payload: fullPayload, cfg });
  assert.equal(res.buckets.length, 1, "only bucket B has post-seed turns; bucket A has nothing new");
  assert.equal(res.buckets[0].peer, "proj-b");
  const sent = mock.sessions.get(res.buckets[0].sessionId).messages;
  assert.equal(sent.length, 4, "only B's 4 messages captured, A's earlier 4 skipped as already delivered");
  const stateAfter = await readHookState(host.id, `${nativeId}__ppr-proj-b`, cfg);
  assert.equal(stateAfter.cursor.hashes.length, 8, "bucket B cursor now covers all 8 canonical messages");
});

test("ensurePeerBucketSession treats 200 and 409 as ensured, others as failure", async () => {
  const ok = await ensurePeerBucketSession(async () => ({ ok: true, status: 200 }), "s1", "proj-a");
  assert.equal(ok, true);
  const conflict = await ensurePeerBucketSession(async () => ({ ok: false, status: 409 }), "s1", "proj-a");
  assert.equal(conflict, true);
  const fail = await ensurePeerBucketSession(async () => ({ ok: false, status: 500 }), "s1", "proj-a");
  assert.equal(fail, false);
});
