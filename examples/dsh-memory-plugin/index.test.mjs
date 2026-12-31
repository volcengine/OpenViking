// First: the modules below read the home as they load.
import "./testing/temp-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "./index.mjs";
import { pluginMessage } from "./host.mjs";

const INPUT = { endpoint: "http://127.0.0.1:1933", workspacePeer: false };
const message = text => ({ role: "user", content: [{ type: "text", text }], source: { kind: "user" } });
const effectCtx = () => {
  const disposers = [];
  return { disposers, effect(execute) { disposers.push(execute()); return async () => {}; } };
};

function setup(t, input = {}) {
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

test("a resumed profile supersedes only visible OpenViking startup blocks", async t => {
  const { handlers } = setup(t, { autoRecall: false, syncTurns: false });
  const agent = agentFor("resume");
  const { session } = agent;
  const start = body => `<openviking-context source="session-start">\n${body}\n</openviking-context>`;
  const profile = '<user-profile uri="viking://user/default/memories/profile.md">\nOld preference\n</user-profile>';
  const memories = "<available-memories>\nold-index\n</available-memories>";
  const skills = "<available-skills>3 OpenViking skills</available-skills>";
  const archive = "<session-archive>\n  <archive-overview>Keep this.</archive-overview>\n</session-archive>";
  const pointer = '<openviking-context source="session-history">\nLook here.\n</openviking-context>';
  const instructions = text => pluginMessage(text, { form: "instructions" });
  const mixed = instructions(start([profile, memories, skills, archive].join("\n")) + "\n\n" + pointer);
  const history = [
    instructions(start(profile)), // fork-inherited
    instructions(start(profile)), // already compacted
    mixed, instructions(start(skills)), instructions(start(memories) + "\n\n" + pointer),
    instructions(start(archive)), message(start(profile)),
    { ...mixed, source: { ...mixed.source, kind: "plugin:other" } },
    pluginMessage(start(profile), { form: "recall" }),
    instructions(start("<unknown>leave intact</unknown>")),
    instructions(start(profile.replace("Old preference", "<session-archive>ambiguous</session-archive>"))),
  ];
  const writes = [];
  Object.assign(session, {
    seq: history.length, surface: { nodes: history.map((_, i) => i).filter(i => i !== 1) },
    isOwnSeq: seq => seq !== 0,
    readEvents: async seq => [{ type: "user/message", data: history[seq] }],
    deriveEventMessage: event => event.data,
    append: (type, data, intent) => writes.push({ type, data, ...intent }),
  });
  await handlers.get("agent/created")({ agent, source: "resume" });
  assert.equal(writes.length, 0);
  const [fresh] = agent.injected;
  const prompt = message("make a report");
  const step = (decision, signal = new AbortController().signal) =>
    handlers.get("agent/pre-step")({ agent, signal }, async () => decision);
  const decision = messages => ({ kind: "enter", messages, startsRequestSeries: true });
  const archiveOnly = { ...fresh, content: instructions(start(archive)).content };
  await step(decision([archiveOnly, prompt]));
  await step({ kind: "reject" });
  await step(decision([fresh, prompt]), AbortSignal.abort());
  assert.deepEqual(writes, []);
  const result = await step(decision([mixed, fresh, prompt]));
  assert.ok(result.startsRequestSeries);
  assert.deepEqual(result.messages[1], prompt);
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[0].content[0].text, start(archive) + "\n\n" + pointer);
  assert.deepEqual(writes[0], { type: "user/message", data: fresh, surfaceOp: "append" });
  for (const [i, seq] of [2, 3, 4].entries()) {
    assert.deepEqual(writes[i + 1].surfaceOp, { op: "replace", startSeq: seq, endSeq: seq });
    assert.deepEqual(writes[i + 1].sourceEventSeqs, [seq]);
  }
  assert.deepEqual(writes.slice(1).map(w => w.data.content[0].text), [
    start(archive) + "\n\n" + pointer, "A later OpenViking session-start message supersedes this profile.", pointer,
  ]);

  // The host can restore an inbox claim after its profile was already written.
  history.push(fresh);
  session.surface.nodes = [history.length - 1];
  const replayed = await step(decision([fresh]));
  assert.equal(writes.length, 4);
  assert.deepEqual(replayed.messages.map(m => m.source.form), ["notice"]);
});

for (const matches of [true, false]) {
  test(`unchanged resume checks the last visible profile once (matches: ${matches})`, async t => {
    const { handlers } = setup(t, { autoRecall: false, syncTurns: false, resumeArchiveInject: false });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const first = agentFor("legacy");
    const created = handlers.get("agent/created");
    await created({ agent: first, source: "startup" });
    const current = first.injected[0].content[0].text;
    const old = current.replace("User likes blue.", "User likes orange.");
    const archive = "<session-archive>\n  <archive-overview>Keep.</archive-overview>\n</session-archive>";
    const archived = old.replace("</openviking-context>", archive + "\n</openviking-context>");
    const history = [archived, current, old, matches ? current : old].map(text => pluginMessage(text, { form: "instructions" }));
    const agent = agentFor("legacy");
    const writes = [];
    let reads = 0;
    Object.assign(agent.session, {
      seq: history.length, surface: { nodes: history.map((_, i) => i) }, isOwnSeq: () => true,
      readEvents: async seq => { reads++; return [{ type: "user/message", data: history[seq] }]; },
      deriveEventMessage: event => event.data,
      append: (_type, data, intent) => writes.push({ data, ...intent }),
    });
    t.mock.timers.tick(2100);
    await created({ agent, source: "resume" });
    assert.deepEqual(agent.injected, []);
    const step = (decision, signal = new AbortController().signal) =>
      handlers.get("agent/pre-step")({ agent, signal }, async () => decision);
    const enter = { kind: "enter", messages: [message("continue")] };
    await step({ kind: "reject" });
    await step(enter, AbortSignal.abort());
    assert.equal(reads, 0);
    assert.equal(await step(enter), enter);
    assert.deepEqual(writes.map(w => w.surfaceOp), matches
      ? [0, 1, 2].map(seq => ({ op: "replace", startSeq: seq, endSeq: seq })) : []);
    if (matches) assert.ok(writes[0].data.content[0].text.includes(archive));
    await step(enter);
    assert.equal(reads, history.length);
  });
}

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
