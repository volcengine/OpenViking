import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeTurnPeerPlan, validateProjectPeerRouting } from "../project-peer.mjs";
import { decode } from "../decode.mjs";
import { loadConfig } from "../config.mjs";
import { turnMessages } from "../shared/flow/capture.mjs";
import { addAgentMessages } from "../shared/agent-hook-runtime.mjs";
import { captureFlowConfig, fetchProjectProfile } from "../runtime.mjs";

const routing = (extra = {}) => validateProjectPeerRouting({
  enabled: true,
  projects: [
    { peerId: "proj-a", roots: ["E:/work/projA"] },
    { peerId: "proj-b", roots: ["E:\\work\\projB\\"] },
  ],
  ...extra,
});

const userText = (text) => ({ role: "user", content: [{ type: "text", text }] });
const toolCall = (input, id = "call-1") => ({ role: "assistant", content: [{ type: "tool_use", id, name: "read_file", input }] });
const toolResult = (content, id = "call-1") => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
const assistantText = (text) => ({ role: "assistant", content: [{ type: "text", text }] });

test("validateProjectPeerRouting defaults and rejects malformed values", () => {
  assert.equal(validateProjectPeerRouting(undefined), undefined);
  assert.equal(validateProjectPeerRouting(null), undefined);
  const r = routing();
  assert.equal(r.enabled, true);
  assert.equal(r.matchTextPaths, true);
  assert.equal(r.sticky, true);
  assert.equal(r.caseSensitive, false);
  assert.equal(r.fallback, "global");
  assert.deepEqual(r.projects[1].roots, ["E:/work/projB"]);

  const invalid = [
    42,
    { enabled: "yes" },
    { projects: "bad" },
    { projects: [{ peerId: "has space", roots: ["E:/ok/dir"] }] },
    { projects: [{ peerId: "__self", roots: ["E:/ok/dir"] }] },
    { projects: [{ peerId: "ok", roots: [] }] },
    { projects: [{ peerId: "ok", roots: ["E:"] }] },
    { fallback: "bad peer" },
    { sticky: "yes" },
  ];
  for (const value of invalid) {
    assert.throws(() => validateProjectPeerRouting(value), (err) => err?.code === "invalid", JSON.stringify(value));
  }
});

test("turn grouping assigns one peer per exchange and ignores paths mentioned only in tool results", () => {
  const messages = [
    userText("Please read file A"),
    toolCall({ path: "E:\\work\\projA\\src\\a.ts" }),
    toolResult("This file happens to mention E:/work/projB/other.ts"),
    assistantText("Read done"),
    userText("Now inspect B"),
    toolCall({ path: "E:/work/projB/b.ts" }, "call-2"),
    toolResult("ok B", "call-2"),
    assistantText("B done"),
  ];
  const plan = computeTurnPeerPlan(messages, { cwd: "E:/cwd", routing: routing() });
  assert.equal(plan.enabled, true);
  assert.deepEqual(plan.turnPeers, ["proj-a", "proj-a", "proj-a", "proj-a", "proj-b", "proj-b", "proj-b", "proj-b"]);
  assert.equal(plan.stickyAfter(4), "proj-a");
  assert.equal(plan.stickyAfter(8), "proj-b");
});

test("stickiness carries bare follow-ups and is deterministic across cursor boundaries", () => {
  const first = [
    userText("Inspect A"),
    toolCall({ file_path: "E:/work/projA/a.ts" }),
    toolResult("body"),
    assistantText("ok"),
  ];
  const fullMessages = [
    ...first,
    userText("Use option two without mentioning a path"),
    assistantText("understood"),
    userText("Now switch to B at E:/work/projB"),
    assistantText("switched"),
  ];
  const full = computeTurnPeerPlan(fullMessages, { routing: routing() });
  assert.deepEqual(full.turnPeers, ["proj-a", "proj-a", "proj-a", "proj-a", "proj-a", "proj-a", "proj-b", "proj-b"]);

  // Resume after first 4 messages with persisted cursor.projectPeer -> identical continuation.
  const resumed = computeTurnPeerPlan(fullMessages.slice(4), { initialSticky: full.stickyAfter(4), routing: routing() });
  assert.deepEqual(resumed.turnPeers, full.turnPeers.slice(4));
  assert.equal(resumed.stickyAfter(resumed.turnPeers.length), full.stickyAfter(fullMessages.length));

  // Replay determinism: compare data fields (closure functions compared by behavior).
  const replay = computeTurnPeerPlan(fullMessages, { routing: routing() });
  assert.deepEqual(replay.turnPeers, full.turnPeers);
  assert.equal(replay.enabled, full.enabled);
  assert.equal(replay.stickyAfter(fullMessages.length), full.stickyAfter(fullMessages.length));
});

test("longest root wins, path boundaries and case sensitivity are respected, JSON escapes collapse", () => {
  const nested = routing({
    projects: [
      { peerId: "outer", roots: ["E:/repo"] },
      { peerId: "inner", roots: ["E:/repo/sub"] },
    ],
  });
  assert.equal(computeTurnPeerPlan([userText("check"), toolCall({ path: "E:/repo/sub/deep/file.ts" })], { routing: nested }).turnPeers[0], "inner");

  // Suffix glued directly to folder name must not match the folder root.
  assert.equal(computeTurnPeerPlan([userText("check"), toolCall({ path: "E:/work/projA-extra/file.ts" })], { routing: routing() }).turnPeers[0], "");

  // JSON-stringified double-escaped backslashes collapse cleanly.
  const jsonish = `{"path":"E:\\\\work\\\\projB\\\\src\\\\b.ts"}`;
  assert.equal(computeTurnPeerPlan([toolCall({ raw: jsonish })], { routing: routing() }).turnPeers[0], "proj-b");

  assert.equal(computeTurnPeerPlan([toolCall({ path: "e:/WORK/PROJA/f.ts" })], { routing: routing() }).turnPeers[0], "proj-a");
  const caseStrict = routing({ caseSensitive: true });
  assert.equal(computeTurnPeerPlan([toolCall({ path: "e:/WORK/PROJA/f.ts" })], { routing: caseStrict }).turnPeers[0], "");
});

test("user text path matching toggle and fallback modes", () => {
  const mention = [userText("Let's compare E:/work/projB/readme.md")];
  assert.equal(computeTurnPeerPlan(mention, { routing: routing() }).turnPeers[0], "proj-b");
  assert.equal(computeTurnPeerPlan(mention, { routing: routing({ matchTextPaths: false }) }).turnPeers[0], "");

  // Last fallback "cwd": cwd inside project B root maps to proj-b.
  assert.equal(computeTurnPeerPlan([userText("no paths here")], { cwd: "E:/work/projB/src/deep", routing: routing({ fallback: "cwd" }) }).turnPeers[0], "proj-b");
  // fallback cwd outside roots -> global ("").
  assert.equal(computeTurnPeerPlan([userText("no paths")], { cwd: "E:/elsewhere", routing: routing({ fallback: "cwd" }) }).turnPeers[0], "");
  // explicit fallback peerId
  assert.equal(computeTurnPeerPlan([userText("no paths")], { routing: routing({ fallback: "misc-project" }) }).turnPeers[0], "misc-project");
  // sticky only inherits configured project peers (removed/stale peer in cursor is ignored)
  assert.equal(computeTurnPeerPlan([userText("bare followup")], { initialSticky: "removed-peer", routing: routing() }).turnPeers[0], "");
});

test("flow turnMessages and real addAgentMessages preserve explicit peer_id over default peer", async () => {
  const decoded = {
    turns: [
      { role: "user", payload: { role: "user", content: "hi A" }, turnId: "t1", peer: "proj-a" },
      { role: "assistant", payload: { role: "assistant", content: "ok A" }, turnId: "t2" },
    ],
    toolNames: {},
  };
  const built = turnMessages(decoded, { captureMode: "always" });
  assert.equal(built[0].peer_id, "proj-a");
  assert.equal(built[1].peer_id, undefined);

  const sentBodies = [];
  const fakeFetch = async (url, init) => {
    sentBodies.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };
  const res = await addAgentMessages(fakeFetch, "sess-1", built, "default-cwd-peer", { queue: false });
  assert.equal(res.sent, 2);
  assert.ok(sentBodies.length >= 1);
  const sentMessages = sentBodies.flatMap((b) => b.messages || [b]);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].peer_id, "proj-a");
  assert.equal(sentMessages[1].peer_id, "default-cwd-peer");
});

test("decode integration: turn.peer routing, cursor projectPeer persistence and disabled compatibility", () => {
  const makePayload = (msgs, replyText = "done") => ({
    protocol: "chat",
    body: { messages: msgs },
    reply: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: replyText } }] },
    cwd: "E:/cwd",
  });
  const user1 = { role: "user", content: "read A" };
  const toolA = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"E:/work/projA/a.ts"}' } }] };
  const resultA = { role: "tool", tool_call_id: "c1", content: "contents A" };
  const p1 = makePayload([user1, toolA, resultA], "finished A");
  const d1 = decode({ payload: p1, cfg: { peerId: "must-not-appear", projectPeerRouting: routing() } });
  assert.ok(d1.turns.length >= 2);
  assert.ok(d1.turns.every((turn) => turn.peer === "proj-a"));
  assert.ok(d1.turns.every((turn) => turn.payload && turn.payload.peer_id === undefined));
  assert.equal(d1.cursorAfter(d1.turns.length).projectPeer, "proj-a");

  // Next turn bare follow-up continues from cursor with sticky proj-a.
  const p2msgs = [...p1.body.messages, p1.reply.choices[0].message, { role: "user", content: "just pick plan B" }];
  const p2 = makePayload(p2msgs, "picked B");
  const d2 = decode({ payload: p2, cursor: d1.cursorAfter(d1.turns.length), cfg: { projectPeerRouting: routing() } });
  assert.ok(d2.turns.length > 0);
  assert.ok(d2.turns.every((turn) => turn.peer === "proj-a"));

  const halfCursor = d1.cursorAfter(1);
  assert.equal(halfCursor.projectPeer, "proj-a");

  // Disabled routing: identical shape to previous version (no peer on turns, no projectPeer in cursor).
  const plain = decode({ payload: p1, cfg: { peerId: "x" } });
  assert.ok(plain.turns.every((turn) => !Object.hasOwn(turn, "peer")));
  assert.deepEqual(Object.keys(plain.cursorAfter(1)), ["hashes"]);
});

test("captureFlowConfig only clears workspacePeer during capture when routing is enabled", () => {
  const off = captureFlowConfig({ autoCapture: true }, "scope-1");
  assert.equal(Object.hasOwn(off, "workspacePeer"), false);
  const on = captureFlowConfig({ projectPeerRouting: { enabled: true }, peerId: "explicit-peer" }, "scope-1");
  assert.equal(on.workspacePeer, false);
  assert.equal(on.peerId, undefined);
  assert.equal(on.hookStateDir.length > 0, true);
});

test("fetchProjectProfile strips MEMORY_FIELDS, passes auth and degrades safely", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      json: async () => ({ result: "# Proj A\n- fact\n<!-- MEMORY_FIELDS\n{\n  \"version\": 1\n}\n-->\n" }),
    };
  };
  const cfg = { baseUrl: "http://127.0.0.1:1933/", apiKey: "k-test", user: "default", userAgent: "test/1" };
  const out = await fetchProjectProfile(cfg, "proj-a", { fetchImpl });
  assert.equal(out, "# Proj A\n- fact");
  assert.match(calls[0].url, /uri=viking%3A%2F%2Fuser%2Fdefault%2Fpeers%2Fproj-a%2Fmemories%2Fprofile\.md/);
  assert.equal(calls[0].init.headers.Authorization, "Bearer k-test");

  assert.equal(await fetchProjectProfile(cfg, "bad peer id", { fetchImpl }), "");
  assert.equal(calls.length, 1, "invalid peerId must not issue HTTP");
  const failFetch = async () => { throw new Error("network down"); };
  assert.equal(await fetchProjectProfile(cfg, "proj-a", { fetchImpl: failFetch }), "");
  const httpFail = async () => ({ ok: false, status: 404 });
  assert.equal(await fetchProjectProfile(cfg, "proj-a", { fetchImpl: httpFail }), "");
});

test("loadConfig reads validated projectPeerRouting and projectProfileRecall from plugin.magpie", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ov-magpie-ppr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "ovcli.conf");
  writeFileSync(file, JSON.stringify({
    url: "http://127.0.0.1:1933",
    account: "default",
    user: "default",
    plugin: {
      magpie: {
        projectPeerRouting: {
          enabled: true,
          projects: [{ peerId: "proj-a", roots: ["E:\\work\\projA\\"] }],
          fallback: "global",
        },
        projectProfileRecall: true,
      },
    },
  }), "utf8");
  const cfg = loadConfig({ OPENVIKING_CLI_CONFIG_FILE: file }, {});
  assert.equal(cfg.projectPeerRouting.enabled, true);
  assert.deepEqual(cfg.projectPeerRouting.projects[0].roots, ["E:/work/projA"]);
  assert.equal(cfg.projectProfileRecall, true);

  // Disabled by default (keys absent) when not configured.
  writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:1933" }), "utf8");
  const plain = loadConfig({ OPENVIKING_CLI_CONFIG_FILE: file }, {});
  assert.equal(Object.hasOwn(plain, "projectPeerRouting"), false);
  assert.equal(Object.hasOwn(plain, "projectProfileRecall"), false);

  // Invalid types are rejected with code "invalid".
  writeFileSync(file, JSON.stringify({
    url: "http://127.0.0.1:1933",
    plugin: { magpie: { projectPeerRouting: { enabled: true, projects: [{ peerId: "bad id", roots: ["E:/x/y"] }] } } },
  }), "utf8");
  assert.throws(() => loadConfig({ OPENVIKING_CLI_CONFIG_FILE: file }, {}), (err) => err?.code === "invalid");
});
