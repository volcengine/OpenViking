import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { loadConfig } from "../config.mjs";
import { captureDirectory } from "../capture.mjs";
import { legacyHashes } from "../decode.mjs";
import { recallRequest, captureResponse, serializeSession, settleSession } from "../runtime.mjs";
import { connectionScope, flowConfig } from "../scope.mjs";

const question = "Remember my project preference";
const user = (content = question) => ({ role: "user", content });
const assistant = (content = "I understand your project preference") => ({ role: "assistant", content });
const body = (messages = [user()]) => ({ model: "test-model", messages });
const reply = (message = assistant()) => ({ choices: [{ finish_reason: "stop", message }] });
const texts = (messages) => messages.map((message) => message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n"));

async function fixture(t, patch = {}, onWrite = async () => {}) {
  const dir = await mkdtemp(join(tmpdir(), "ov-magpie-flow-"));
  const calls = [], writes = [], scopes = new Set();
  let offline = false;
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    const call = { path: req.url, method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    calls.push(call);
    if (/\/messages(?:\/batch)?$/.test(call.path)) {
      if (typeof offline === "function" ? offline(call) : offline) { res.writeHead(503); res.end(JSON.stringify({ status: "error" })); return; }
      writes.push(...(call.body.messages || [call.body]));
      await onWrite(call);
    }
    const result = call.path.startsWith("/api/v1/search/") ? { rendered: "Recall before capture" }
      : call.path === "/api/v1/system/status" ? { user: "default" }
        : call.path.startsWith("/api/v1/content/read") ? "" : {};
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ status: "ok", result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const configPath = join(dir, "ovcli.conf"), dataDir = join(dir, "state");
  const file = { url: `http://127.0.0.1:${server.address().port}`, api_key: "fixture", user: "default",
    ...patch, plugin: { magpie: { autoRecall: false, autoCapture: true, dataDir, ...patch.plugin?.magpie } } };
  await writeFile(configPath, JSON.stringify(file));
  const env = { OPENVIKING_CLI_CONFIG_FILE: configPath };
  const cfg = loadConfig(env);
  const context = (extra = {}) => ({ origin: "local", protocol: "chat", session: "conversation", agent: "pi", query: question, state: {}, ...extra });
  const request = async (wire = body(), ctx = context(), config = cfg) => {
    scopes.add(connectionScope(config, ctx));
    const output = await recallRequest(wire, ctx, env, config);
    if (ctx.state?.capture?.scope) scopes.add(ctx.state.capture.scope);
    return { ctx, output };
  };
  const settle = (ctx, config = cfg) => settleSession(ctx.state?.capture?.scope || connectionScope(config, ctx));
  t.after(async () => {
    await Promise.all([...scopes].map(settleSession));
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, env, cfg, context, calls, writes, request, settle, offline: (value) => { offline = value; } };
}

test("capture uses one flow cursor and configures server commit policy once", async (t) => {
  const f = await fixture(t, { actor_peer_id: "project" });
  const { ctx } = await f.request();
  await captureResponse(reply(), { ...ctx, success: true }, f.cfg);
  assert.deepEqual(texts(f.writes), [question, assistant().content]);
  assert.ok(f.writes.every((message) => message.peer_id === "project" && /^magpie:[a-f0-9]{64}$/.test(message.turn_id)));
  await captureResponse(reply(), { ...ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 2);
  const second = await f.request(body([user(), assistant(), user("A second preference")]));
  await captureResponse(reply(assistant("Noted the second preference")), { ...second.ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 4);
  const policies = f.calls.filter((call) => call.path.endsWith("/api/v1/sessions"));
  assert.equal(policies.length, 1);
  assert.equal(policies[0].method, "POST");
  assert.ok(policies[0].body.auto_commit_policy.pending_token_threshold > 0);
  // Codex context fragments neither block the first-turn binding nor reach the session.
  const env = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/example</cwd>\n</environment_context>" }] };
  const codex = await f.request({ model: "test-model", store: false, input: [env, user(), { type: "configuration_update", reasoning: { effort: "high" } }] },
    f.context({ protocol: "responses", session: "codex" }));
  await captureResponse({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: assistant().content }] }] },
    { ...codex.ctx, success: true }, f.cfg);
  assert.deepEqual(texts(f.writes.slice(4)), [question, assistant().content]);
  // Harness trailing <system-reminder> and clock metadata items also neither block binding nor enter capture.
  const harnessReminder = { role: "user", content: [{ type: "text", text: "<system-reminder>\nWorkspace rules\n</system-reminder>" }] };
  const harnessClock = { role: "user", content: [{ type: "text", text: "Time sampled while preparing turn 1, step 1: 2026-12-11T06:11:35+08:00[Asia/Shanghai]\nBrowser time zone for this request: unavailable." }] };
  const dsh = await f.request(body([user(), harnessReminder, harnessClock]), f.context({ protocol: "chat", session: "dsh-harness" }));
  await captureResponse(reply(), { ...dsh.ctx, success: true }, f.cfg);
  assert.deepEqual(texts(f.writes.slice(6)), [question, assistant().content]);
  assert.equal(f.calls.filter((call) => call.path.endsWith("/commit")).length, 0);
});

test("the next full history recovers a missing callback and a late response adds no duplicate", async (t) => {
  const f = await fixture(t);
  const first = await f.request(); await f.settle(first.ctx);
  assert.equal(f.writes.length, 0);
  const next = await f.request(body([user(), assistant(), user("Next question")]));
  await f.settle(next.ctx);
  assert.deepEqual(texts(f.writes), [question, assistant().content]);
  await captureResponse(reply(), { ...first.ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 2);
  await captureResponse(reply(assistant("Second answer")), { ...next.ctx, success: true }, f.cfg);
  assert.deepEqual(texts(f.writes), [question, assistant().content, "Next question", "Second answer"]);
});

test("recall is fetched before catch-up writes on the next request", async (t) => {
  const f = await fixture(t, { plugin: { magpie: { autoRecall: true } } });
  const first = await f.request(); await f.settle(first.ctx);
  const before = f.calls.length;
  const next = await f.request(body([user(), assistant(), user("What is the next preference?")]), f.context({ query: "What is the next preference?" }));
  assert.match(JSON.stringify(next.output), /Recall before capture/);
  await f.settle(next.ctx);
  const paths = f.calls.slice(before).map((call) => call.path);
  assert.ok(paths.findIndex((path) => path.startsWith("/api/v1/search/")) < paths.findIndex((path) => path.endsWith("/messages/batch")));
});

test("failed, unfinished and disabled responses do not capture; current connection still owns writes", async (t) => {
  const f = await fixture(t);
  const { ctx } = await f.request(); await f.settle(ctx);
  await captureResponse(reply(), { ...ctx, success: false }, f.cfg);
  await captureResponse({ choices: [{ finish_reason: "length", message: assistant() }] }, { ...ctx, success: true }, f.cfg);
  for (const cfg of [{ ...f.cfg, enabled: false }, { ...f.cfg, autoCapture: false }, { ...f.cfg, apiKey: "rotated" }])
    await captureResponse(reply(), { ...ctx, success: true }, cfg);
  assert.equal(f.writes.length, 0);
  await captureResponse(reply(), { ...ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 2);
});

test("capture does not attach to unknown history or send a rewritten delivered prefix", async (t) => {
  const f = await fixture(t);
  const unknown = await f.request(body([user(), assistant(), user("Unknown later history")]), f.context({ session: "unknown" }));
  await captureResponse(reply(), { ...unknown.ctx, success: true }, f.cfg);
  assert.equal(unknown.ctx.state.capture, undefined);
  const first = await f.request(); await captureResponse(reply(), { ...first.ctx, success: true }, f.cfg);
  const rewritten = await f.request(body([user(), assistant("Edited answer"), user("Next question")]));
  await captureResponse(reply(), { ...rewritten.ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 2);
});

test("workspace peer is derived for capture and an explicit peer keeps precedence", async (t) => {
  const f = await fixture(t);
  const cwd = join(f.dir, "workspace"); await mkdir(cwd);
  execFileSync("git", ["init", "--quiet", cwd]);
  execFileSync("git", ["-C", cwd, "remote", "add", "origin", "https://github.com/example/project.git"]);
  for (const [session, config] of [["workspace", f.cfg], ["explicit", { ...f.cfg, peerId: "chosen-project" }], ["no-directory", f.cfg]]) {
    const before = f.writes.length;
    const { ctx } = await f.request(body(), f.context({ session, ...(session === "no-directory" ? {} : { cwd }) }), config);
    await captureResponse(reply(), { ...ctx, success: true }, config);
    const messages = f.writes.slice(before);
    assert.equal(messages.length, 2);
    if (session === "no-directory") assert.ok(messages.every((message) => !message.peer_id));
    else if (session === "explicit") assert.ok(messages.every((message) => message.peer_id === "chosen-project"));
    else assert.ok(messages.every((message) => message.peer_id && message.peer_id.includes("project")));
  }
});

test("legacy delivered hashes are adopted and only this scope's old snapshots are removed", async (t) => {
  const f = await fixture(t, { actor_peer_id: "legacy-project" });
  const { ctx } = await f.request(); await f.settle(ctx);
  const scope = connectionScope(f.cfg, ctx);
  await mkdir(join(f.cfg.dataDir, "capture", "state"), { recursive: true });
  await writeFile(join(f.cfg.dataDir, "capture", "state", `${scope}.json`), JSON.stringify({ hashes: legacyHashes([user(), assistant()], f.cfg) }));
  const own = join(captureDirectory(f.cfg, ctx), "pending"), other = join(f.cfg.dataDir, "capture", "other", "pending");
  for (const directory of [own, other]) { await mkdir(directory, { recursive: true }); await writeFile(join(directory, "snapshot.json"), "{}"); }
  const next = await f.request(body([user(), assistant(), user("New question")]));
  await captureResponse(reply(assistant("New answer")), { ...next.ctx, success: true }, f.cfg);
  assert.deepEqual(texts(f.writes), ["New question", "New answer"]);
  await assert.rejects(readdir(own), { code: "ENOENT" });
  assert.deepEqual(await readdir(other), ["snapshot.json"]);
  const state = JSON.parse(await readFile(join(flowConfig(f.cfg, scope).hookStateDir, "magpie", `${scope}.json`), "utf8"));
  assert.equal(state.cursor.hashes.length, 4);
});

test("offline capture is replayed from this connection's pending directory", async (t) => {
  const f = await fixture(t);
  const first = await f.request(); await f.settle(first.ctx);
  f.offline(true);
  await captureResponse(reply(), { ...first.ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 0);
  const pending = flowConfig(f.cfg, connectionScope(f.cfg, first.ctx)).pendingDir;
  assert.ok((await readdir(pending)).some((file) => file.endsWith(".json")));
  f.offline(false);
  const next = await f.request(body([user(), assistant(), user("Next question")])); await f.settle(next.ctx);
  assert.deepEqual(texts(f.writes), [question, assistant().content]);
  await captureResponse(reply(assistant("Next answer")), { ...next.ctx, success: true }, f.cfg);
  assert.deepEqual(texts(f.writes), [question, assistant().content, "Next question", "Next answer"]);
});

test("capture settings remain file-pinned and strict", async (t) => {
  const f = await fixture(t);
  const cfg = loadConfig(f.env, { autoCapture: false, baseUrl: "http://wrong", apiKey: "wrong", nativeAgents: ["pi"] });
  assert.equal(cfg.autoCapture, false); assert.equal(cfg.baseUrl, f.cfg.baseUrl); assert.equal(cfg.apiKey, "fixture");
  assert.deepEqual(cfg.nativeAgents, ["pi", "openviking-models"]);
  for (const nativeAgents of ["pi", [""]]) assert.throws(() => loadConfig(f.env, { nativeAgents }), /invalid/);
});


test("a client with only MCP tools continues recall and capture", async (t) => {
  const f = await fixture(t, { plugin: { magpie: { autoRecall: true } } });
  const wire = { ...body(), tools: [{ type: "function", function: { name: "mcp__openviking__find", parameters: {} } }] };
  const { ctx, output } = await f.request(wire);
  assert.match(JSON.stringify(output), /Recall before capture/);
  assert.equal(ctx.state.nativeOwner, undefined);
  await captureResponse(reply(), { ...ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 2);
});

test("complete tool transport reaches the session with call and result evidence", async (t) => {
  const f = await fixture(t);
  const first = await f.request(); await f.settle(first.ctx);
  const tools = [
    { role: "assistant", content: null, tool_calls: [{ id: "lookup-1", type: "function", function: { name: "lookup", arguments: '{"uri":"README.md"}' } }] },
    { role: "tool", tool_call_id: "lookup-1", content: "Documentation found" },
  ];
  const next = await f.request(body([user(), ...tools]));
  await captureResponse(reply(), { ...next.ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 4);
  const evidence = f.writes.flatMap((message) => message.parts).filter((part) => part.type === "tool");
  assert.equal(evidence.length, 2);
  assert.deepEqual(evidence.map((part) => part.tool_id), ["lookup-1", "lookup-1"]);
  assert.ok(evidence.every((part) => part.tool_name === "lookup"));
  assert.match(JSON.stringify(evidence), /Documentation found|README.md/);
});

test("native ownership discovered later suppresses an older response callback", async (t) => {
  const f = await fixture(t);
  const first = await f.request(); await f.settle(first.ctx);
  await f.request(body([user(), assistant(), user('<openviking-context source="native">Native memory</openviking-context>\nNext question')]));
  await captureResponse(reply(), { ...first.ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 0);
});


test("sessionless capture is disabled by default and an opted-in conversation has a stable derived scope", async (t) => {
  const f = await fixture(t);
  const ordinary = await f.request(body(), f.context({ session: "" }));
  assert.equal(ordinary.ctx.state.capture, undefined);
  const config = { ...f.cfg, captureWithoutSession: true };
  const first = await f.request(body(), f.context({ session: "" }), config);
  await captureResponse(reply(), { ...first.ctx, success: true }, config);
  const second = await f.request(body([user(), assistant(), user("Next question")]), f.context({ session: "" }), config);
  await captureResponse(reply(assistant("Next answer")), { ...second.ctx, success: true }, config);
  assert.equal(first.ctx.state.capture.scope, second.ctx.state.capture.scope);
  assert.deepEqual(texts(f.writes), [question, assistant().content, "Next question", "Next answer"]);
});


function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function holdSession(scope, afterRelease = async () => {}) {
  const entered = deferred(), release = deferred();
  let completed = false;
  const held = serializeSession(scope, async () => {
    entered.resolve();
    await release.promise;
    await afterRelease();
    completed = true;
  });
  await entered.promise;
  return { release: release.resolve, held, get completed() { return completed; } };
}

test("native takeover marks ownership before the held writer settles and then clears its queue", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const first = await f.request(); await f.settle(first.ctx);
  const scope = connectionScope(f.cfg, first.ctx);
  const directories = [join(captureDirectory(f.cfg, first.ctx), "pending"), flowConfig(f.cfg, scope).pendingDir];
  const seed = async (name) => {
    for (const directory of directories) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, name), "{}");
    }
  };
  await seed("already-pending.json");
  const held = await holdSession(scope, () => seed("late-write.json"));
  const callsBefore = f.calls.length;
  try {
    const native = await f.request(body([user('<openviking-context source="native">Native owner</openviking-context>')]));
    assert.equal(native.output, undefined);
    assert.equal(native.ctx.state.nativeOwner, true);
    assert.equal(held.completed, false, "takeover returns while the earlier write still holds the queue");
    assert.equal(await readFile(join(captureDirectory(f.cfg, first.ctx), "native-owner"), "utf8"), "");
    // Existing rows stay inert until the writer settles; cleanup must not race
    // the failed write that cancellation may still enqueue.
    for (const directory of directories) assert.ok((await readdir(directory)).includes("already-pending.json"));
    held.release();
    await f.settle(native.ctx);
    for (const directory of directories) await assert.rejects(readdir(directory), { code: "ENOENT" });
    await captureResponse(reply(), { ...first.ctx, success: true }, f.cfg);
    assert.equal(f.calls.length, callsBefore);
  } finally { held.release(); await held.held; await settleSession(scope); }
});

for (const cancellation of ["host abort", "request deadline"]) {
  test(`${cancellation} answers a queued request before release and prevents later HTTP`, { timeout: 5000 }, async (t) => {
    const f = await fixture(t, { plugin: { magpie: { autoRecall: true } } });
    const queued = deferred(), controller = new AbortController(), reports = [];
    const ctx = f.context({ signal: controller.signal, report: (outcome) => reports.push(outcome),
      options: { get gatewayTimeoutMs() { queued.resolve(); return cancellation === "host abort" ? 1000 : 300; } } });
    const scope = connectionScope(f.cfg, ctx);
    const held = await holdSession(scope);
    const originalTail = settleSession(scope);
    try {
      const request = f.request(body(), ctx);
      await queued.promise;
      assert.notEqual(settleSession(scope), originalTail, "the request has joined the held queue");
      if (cancellation === "host abort") controller.abort();
      const result = await request;
      assert.equal(result.output, undefined);
      assert.equal(held.completed, false);
      assert.deepEqual(reports, ["unavailable"]);
      assert.equal(f.calls.length, 0);
      held.release();
      await settleSession(scope);
      assert.equal(f.calls.length, 0, "an expired queued operation must not start recall or capture later");
      assert.equal(ctx.state.capture, undefined);
    } finally { held.release(); await held.held; await settleSession(scope); }
  });
}

test("a failed replay holds newer capture behind the old messages until recovery", async (t) => {
  const f = await fixture(t);
  const first = await f.request(); await f.settle(first.ctx);
  f.offline(true);
  await captureResponse(reply(), { ...first.ctx, success: true }, f.cfg);
  const pending = flowConfig(f.cfg, connectionScope(f.cfg, first.ctx)).pendingDir;
  assert.equal((await readdir(pending)).filter((file) => file.endsWith(".json")).length, 2);
  // Replayed single messages fail while a newer batch would be accepted.
  f.offline((call) => call.path.endsWith("/messages"));
  const secondBody = body([user(), assistant(), user("Second question")]);
  const second = await f.request(secondBody); await f.settle(second.ctx);
  await captureResponse(reply(assistant("Second answer")), { ...second.ctx, success: true }, f.cfg);
  assert.equal(f.writes.length, 0, "new batches cannot overtake failed replay");
  assert.equal((await readdir(pending)).filter((file) => file.endsWith(".json")).length, 4);
  f.offline(false);
  const third = await f.request(body([...secondBody.messages, assistant("Second answer"), user("Third question")]));
  await f.settle(third.ctx);
  assert.deepEqual(texts(f.writes), [question, assistant().content, "Second question", "Second answer"]);
  assert.equal((await readdir(pending)).filter((file) => file.endsWith(".json")).length, 0);
});


test("native takeover during a multi-batch capture stops the undispatched remainder", { timeout: 5000 }, async (t) => {
  const firstBatch = deferred(), acknowledge = deferred();
  let acknowledgementReleased = false;
  const f = await fixture(t, {}, async (call) => {
    if (call.body.messages?.length === 100) {
      firstBatch.resolve();
      await acknowledge.promise;
      acknowledgementReleased = true;
    }
  });
  const initial = await f.request(); await f.settle(initial.ctx);
  const history = [user(), assistant(), ...Array.from({ length: 59 }, (_, index) => [
    user(`Historical question ${index + 2}`), assistant(`Historical answer ${index + 2}`),
  ]).flat()];
  assert.equal(history.length, 120);
  const scope = connectionScope(f.cfg, initial.ctx);
  const pending = [join(captureDirectory(f.cfg, initial.ctx), "pending"), flowConfig(f.cfg, scope).pendingDir];
  try {
    await f.request(body([...history, user("Current question")]));
    await firstBatch.promise;
    assert.equal(f.writes.length, 100);
    assert.equal(acknowledgementReleased, false);
    for (const directory of pending) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "unsent.json"), "{}");
    }
    const takeover = await f.request(body([user('<openviking-context source="native">Native owner</openviking-context>')]));
    assert.equal(takeover.ctx.state.nativeOwner, true);
    assert.equal(takeover.output, undefined);
    assert.equal(acknowledgementReleased, false, "takeover returns before the first batch acknowledgement");
    assert.equal(await readFile(join(captureDirectory(f.cfg, initial.ctx), "native-owner"), "utf8"), "");
    acknowledge.resolve();
    await settleSession(scope);
    assert.deepEqual(texts(f.writes), history.slice(0, 100).map((message) => message.content),
      "only the already dispatched first batch may reach the server after native takeover");
    assert.equal(f.calls.filter((call) => call.path.endsWith("/messages/batch")).length, 1);
    for (const directory of pending) await assert.rejects(readdir(directory), { code: "ENOENT" });
  } finally { acknowledge.resolve(); await settleSession(scope); }
});
