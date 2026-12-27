// First: the modules below read the home as they load.
import "./testing/temp-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "./index.mjs";

const INPUT = { endpoint: "http://127.0.0.1:1933", workspacePeer: false };
const message = text => ({ role: "user", content: [{ type: "text", text }], source: { kind: "user" } });
const effectCtx = () => {
  const disposers = [];
  return { disposers, effect(execute) { disposers.push(execute()); return async () => {}; } };
};

function setup(t, input = {}, respond = null) {
  const root = mkdtempSync(join(tmpdir(), "dsh-plugin-"));
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("OPENVIKING_")) delete process.env[key];
  Object.assign(process.env, {
    OPENVIKING_CONFIG_FILE: join(root, "ov.conf"),
    OPENVIKING_CLI_CONFIG_FILE: join(root, "ovcli.conf"),
    OPENVIKING_HOME: join(root, "home"),
    OPENVIKING_STATE_DIR: join(root, "state"),
    OPENVIKING_HOOK_STATE_DIR: join(root, "hook-state"),
    OPENVIKING_PENDING_DIR: join(root, "pending"),
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    requests.push({ method: init.method || "GET", path: pathname, body: init.body ? JSON.parse(init.body) : undefined });
    if (respond) {
      const custom = await respond({ method: init.method || "GET", path: pathname, body: init.body ? JSON.parse(init.body) : undefined });
      if (custom !== undefined) return custom;
    }
    const result = pathname === "/api/v1/content/read" ? "User likes blue." : pathname.startsWith("/api/v1/fs/ls") ? [] : {};
    return new Response(JSON.stringify({ status: "ok", result }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const handlers = new Map();
  const warnings = [];
  const plugin = effectCtx();
  const sessions = new Map();
  let provided = null;
  apply({
    logger: { debug() {}, warn: line => warnings.push(line) },
    ...plugin,
    sessions,
    tools: { register() {}, getAll: () => [{ name: "mcp__openviking__search" }, { name: "mcp__openviking__remember" }] },
    plugin() {},
    provide: (key, val) => { if (key === "openvikingMemory") provided = val; },
    get: key => (key === "openvikingMemory" ? provided : undefined),
    set: (key, val) => { if (key === "openvikingMemory") provided = val; },
    on: (name, handler) => handlers.set(name, handler),
  }, { ...INPUT, ...input });
  return { handlers, requests, warnings, plugin, sessions, service: provided };
}

function agentFor(id, header = {}) {
  const injected = [];
  const restrictions = [];
  const guards = [];
  const base = effectCtx();
  return {
    status: "idle",
    injected,
    restrictions,
    guards,
    inject: m => injected.push(m),
    session: { id, header: { cwd: tmpdir(), ...header } },
    ctx: {
      ...base,
      tools: {
        restrict: filter => { restrictions.push(filter); return () => { const i = restrictions.indexOf(filter); if (i >= 0) restrictions.splice(i, 1); }; },
        guard: fn => { guards.push(fn); return () => { const i = guards.indexOf(fn); if (i >= 0) guards.splice(i, 1); }; },
      },
    },
  };
}

test("a session runs through the flow: profile at startup, recall per prompt, ordered capture, commits", async t => {
  const { handlers, requests } = setup(t);
  const agent = agentFor("s1");
  assert.equal(await handlers.get("agent/created")({ agent, source: "startup" }), undefined);
  assert.equal(agent.injected.length, 1);
  assert.equal(agent.injected[0].source.form, "instructions");
  assert.match(agent.injected[0].content[0].text, /User likes blue\./);
  assert.ok(!requests.some(r => r.path === "/health" || (r.method === "POST" && r.path === "/api/v1/sessions")));

  const batch = [message("what colour do we deploy with?")];
  const decision = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, async () => ({ kind: "enter", messages: batch, startsRequestSeries: true }));
  assert.equal(decision.startsRequestSeries, true);
  const search = requests.find(r => r.path.startsWith("/api/v1/search/"));
  assert.equal(search.body.query, "what colour do we deploy with?");

  const onEvent = handlers.get("session/event");
  onEvent(agent.session, { type: "user/message", data: message("first") });
  onEvent(agent.session, { type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "second" }] } } });
  onEvent(agent.session, { type: "turn/end", data: {} });
  onEvent(agent.session, { type: "compaction/start", data: {} });
  await handlers.get("session/flush")(agent.session);
  const writes = requests.filter(r => r.method === "POST" && r.path.startsWith("/api/v1/sessions/dsh-s1/"));
  const texts = writes.filter(r => r.path.endsWith("/messages/batch")).flatMap(r => r.body.messages.map(m => m.parts[0].text));
  assert.deepEqual(texts, ["first", "second"]);
  assert.equal(writes.filter(r => r.path.endsWith("/commit")).length, 1);

  onEvent(agent.session, { type: "user/message", data: message("third") });
  await Promise.all(agent.ctx.disposers.map(dispose => dispose()));
  assert.equal(requests.filter(r => r.path === "/api/v1/sessions/dsh-s1/commit").length, 2);
});

test("an older DSH gets one unsupported line and nothing else", async t => {
  const { handlers, requests, warnings } = setup(t);
  const agent = agentFor("old");
  await handlers.get("agent/created")({ agent });
  await handlers.get("agent/created")({ agent: agentFor("old2") });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not supported/);
  handlers.get("session/event")(agent.session, { type: "user/message", data: message("hello") });
  const decision = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, async () => ({ kind: "enter", messages: [message("hello there")] }));
  assert.equal(decision.messages.length, 1);
  await handlers.get("session/flush")(agent.session);
  assert.deepEqual(requests, []);
  assert.equal(handlers.has("agent/session-start"), false);
});

test("skipSubagentSessions leaves subagents alone", async t => {
  const { handlers, requests } = setup(t, { skipSubagentSessions: true });
  const child = agentFor("child", { origin: "subagent" });
  await handlers.get("agent/created")({ agent: child, source: "startup" });
  handlers.get("session/event")(child.session, { type: "user/message", data: message("chatter") });
  await handlers.get("session/flush")(child.session);
  assert.deepEqual(child.injected, []);
  assert.deepEqual(requests, []);
});

test("a session_history call without a session gets the caller's id and its parent chain", async () => {
  const handlers = new Map();
  const calls = [];
  apply({
    logger: {},
    effect: () => async () => {},
    tools: { register() {}, get: () => ({ execute: async args => (calls.push(args), "hit") }) },
    sessions: new Map([["fork", { header: { parentSession: "main", isSeeded: true } }], ["main", { header: {} }]]),
    plugin() {},
    on: (name, handler) => handlers.set(name, handler),
  }, INPUT);
  const agent = { session: { id: "sub", header: { parentSession: "fork", isSeeded: true } } };
  const call = (args, next) => handlers.get("tools/execute")({ name: "mcp__openviking__session_history", arguments: args, agent }, next);
  const result = await call(Object.freeze({ action: "overview" }), async () => assert.fail("a call without session must be filled"));
  assert.deepEqual(calls, [{ action: "overview", session: "dsh-sub,dsh-fork,dsh-main" }]);
  assert.equal(result.value, "hit");
  assert.equal(await call({ session: "dsh-other" }, async () => "untouched"), "untouched");
});

test("mcpEnabled false mounts neither the MCP tools nor the skills", () => {
  const mounted = input => {
    let count = 0;
    apply({ logger: {}, effect: () => async () => {}, tools: { register() {} }, plugin() { count += 1; }, on() {} }, { ...INPUT, ...input });
    return count;
  };
  assert.equal(mounted({}), 2);
  assert.equal(mounted({ mcpEnabled: false }), 0);
});

test("session privacy policy enforces read-only, off, pre-injected stripping, and parent inheritance", async t => {
  const { handlers, requests, sessions, service } = setup(t);
  assert.ok(service, "openvikingMemory service is provided");

  // read-only: recall works, capture/commit are skipped, only write MCP tools are blocked.
  const ro = agentFor("ro");
  sessions.set("ro", ro.session);
  service.setSessionPolicy("ro", "read-only");
  await handlers.get("agent/created")({ agent: ro, source: "startup" });
  assert.ok(ro.guards[0]({ name: "mcp__openviking__remember", agent: ro }));
  assert.ok(ro.guards[0]({ name: "mcp__openviking__invoke_mcp_tool", agent: ro }));
  assert.equal(ro.guards[0]({ name: "mcp__openviking__search", definition: { annotations: { readOnlyHint: false } }, agent: ro }), undefined);
  requests.length = 0;
  await handlers.get("agent/pre-step")({ agent: ro, signal: new AbortController().signal }, async () => ({ kind: "enter", messages: [message("recall query")] }));
  assert.ok(requests.some(r => r.path.startsWith("/api/v1/search/")));
  handlers.get("session/event")(ro.session, { type: "user/message", data: message("private draft") });
  await handlers.get("session/flush")(ro.session);
  assert.equal(requests.filter(r => r.path.includes("/sessions/")).length, 0);

  // off: zero HTTP, strips pre-injected OV context, blocks OV MCP & bundled skills, inherited by child.
  const priv = agentFor("priv");
  const child = agentFor("priv-child", { parentSession: "priv", origin: "subagent" });
  sessions.set("priv", priv.session);
  sessions.set("priv-child", child.session);
  service.setSessionPolicy("priv", "off");
  assert.equal(service.getSessionPolicy("priv-child"), "off");
  requests.length = 0;
  await handlers.get("agent/created")({ agent: priv, source: "startup" });
  await handlers.get("agent/created")({ agent: child, source: "startup" });
  assert.ok(child.guards[0]({ name: "mcp__openviking__search", agent: child }));
  assert.ok(child.guards[0]({ name: "skill", arguments: { name: "openviking-memory" }, agent: child }));
  const preInjected = { role: "user", content: [{ type: "text", text: "<openviking-context>p</openviking-context>" }], source: { kind: "plugin:openviking-memory", plugin: "openviking-memory" } };
  const decision = await handlers.get("agent/pre-step")({ agent: priv, signal: new AbortController().signal }, async () => ({ kind: "enter", messages: [preInjected, message("secret")] }));
  assert.equal(decision.messages.length, 1);
  assert.equal(decision.messages[0].content[0].text, "secret");
  assert.equal(requests.length, 0);
});

// Synthetic sample only; built at runtime so no token-shaped literal sits in source.
const SEAL_TEST_SECRET = ["synthetic", "demo", "token", "7f3a9c"].join("-");
const SEAL_TEST_REF = "{{ov_privacy:alice:viking://~/privacy/auto/demo-ref-1#/values/token}}";
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

function sealResponder(state) {
  return ({ path, body }) => {
    if (path === "/health") return jsonRes({ status: "ok", result: { version: "0.5.7" } });
    if (path !== "/api/v1/privacy-configs/seal") return undefined;
    state.calls.push(body.texts.map(t => t.enroll === true));
    if (state.fail) return jsonRes({ status: "error", error: { message: "seal unavailable" } }, 500);
    const texts = body.texts.map(({ text }) => {
      const replaced = [];
      let from = 0;
      for (;;) {
        const pos = text.indexOf(SEAL_TEST_SECRET, from);
        if (pos === -1) break;
        const start = Array.from(text.slice(0, pos)).length;
        replaced.push({ start, end: start + Array.from(SEAL_TEST_SECRET).length, reference: SEAL_TEST_REF, temporary: false });
        from = pos + SEAL_TEST_SECRET.length;
      }
      return { text, replaced };
    });
    return jsonRes({ status: "ok", result: { texts } });
  };
}

test("sealSecrets is off by default and makes no seal calls", async t => {
  const state = { calls: [], fail: false };
  const { handlers } = setup(t, {}, sealResponder(state));
  const agent = agentFor("plain");
  const raw = { isError: false, value: "v " + SEAL_TEST_SECRET, content: [{ type: "text", text: "c " + SEAL_TEST_SECRET }] };
  const got = await handlers.get("tools/execute")({ name: "mcp__openviking__read", arguments: {}, agent }, async () => raw);
  assert.equal(got, raw);
  assert.deepEqual(state.calls, []);
});

test("sealSecrets seals tool result leaves and honors enrollToolSecrets and session policy off", async t => {
  const state = { calls: [], fail: false };
  const { handlers, sessions, service } = setup(t, { sealSecrets: true }, sealResponder(state));
  const agent = agentFor("sealed");
  sessions.set("sealed", agent.session);
  const next = async () => ({ isError: false, value: { text: "head " + SEAL_TEST_SECRET + " tail", n: 2 }, content: [{ type: "text", text: "body " + SEAL_TEST_SECRET }] });
  const got = await handlers.get("tools/execute")({ name: "mcp__openviking__read", arguments: Object.freeze({ uri: "viking://example/a" }), agent }, next);
  assert.equal(got.isError, false);
  assert.equal(got.value.text, "head " + SEAL_TEST_REF + " tail");
  assert.equal(got.value.n, 2);
  assert.equal(got.content[0].text, "body " + SEAL_TEST_REF);
  assert.deepEqual(state.calls, [[false, false]]);

  service.setSessionPolicy("sealed", "off");
  const offGot = await handlers.get("tools/execute")({ name: "mcp__openviking__read", arguments: {}, agent }, next);
  assert.match(offGot.value.text, new RegExp(SEAL_TEST_SECRET));
  assert.equal(state.calls.length, 1);

  const state2 = { calls: [], fail: false };
  const second = setup(t, { sealSecrets: true, enrollToolSecrets: true }, sealResponder(state2));
  await second.handlers.get("tools/execute")({ name: "mcp__openviking__read", arguments: {}, agent: agentFor("enrolled") }, next);
  assert.deepEqual(state2.calls, [[true, true]]);
});

test("sealSecrets fails closed with withheld tool output instead of original text", async t => {
  const state = { calls: [], fail: true };
  const { handlers } = setup(t, { sealSecrets: true }, sealResponder(state));
  const agent = agentFor("failclosed");
  const next = async () => ({ isError: false, value: "leak " + SEAL_TEST_SECRET, content: [{ type: "text", text: "leak " + SEAL_TEST_SECRET }] });
  const got = await handlers.get("tools/execute")({ name: "mcp__openviking__read", arguments: {}, agent }, next);
  assert.equal(got.isError, true);
  assert.match(got.content[0].text, /OpenViking withheld this tool result/);
  assert.ok(!JSON.stringify(got).includes(SEAL_TEST_SECRET));
});

test("sealSecrets seals startup recall context and omits it when sealing fails", async t => {
  const state = { calls: [], fail: false };
  const respond = (...args) => {
    if (args[0].path === "/api/v1/content/read") return jsonRes({ status: "ok", result: "User secret: " + SEAL_TEST_SECRET });
    return sealResponder(state)(...args);
  };
  const { handlers } = setup(t, { sealSecrets: true }, respond);
  const agent = agentFor("recall-ok");
  await handlers.get("agent/created")({ agent, source: "startup", signal: new AbortController().signal });
  assert.equal(agent.injected.length, 1);
  assert.ok(agent.injected[0].content[0].text.includes(SEAL_TEST_REF));
  assert.ok(!agent.injected[0].content[0].text.includes(SEAL_TEST_SECRET));

  state.fail = true;
  const failedAgent = agentFor("recall-fail");
  await handlers.get("agent/created")({ agent: failedAgent, source: "startup", signal: new AbortController().signal });
  assert.deepEqual(failedAgent.injected, []);
});
