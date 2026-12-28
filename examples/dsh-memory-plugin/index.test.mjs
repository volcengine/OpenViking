// First: the modules below read the home as they load.
import "./testing/temp-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pluginMessage } from "./host.mjs";
import { apply } from "./index.mjs";
import { RECALL_CONTEXT_TEMPLATE } from "./shared/recall-core.mjs";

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

const memory = name => `<memory uri="viking://user/${name}" type="preferences" score="1.00" detail="abstract">\nBody of ${name}\n</memory>`;
const recall = body => pluginMessage(RECALL_CONTEXT_TEMPLATE.replace("{context}", body), { form: "recall" });

function recallSession(agent, history) {
  const events = history.map((data, seq) => ({ seq, type: "user/message", data }));
  const nodes = events.map(event => event.seq);
  const replaced = [];
  Object.assign(agent.session, {
    surface: { nodes }, seq: events.length - 1,
    isOwnSeq: seq => seq !== 0,
    eventAt: seq => events[seq],
    deriveEventMessage: event => event.data,
    append(type, data, { surfaceOp, sourceEventSeqs }) {
      const seq = surfaceOp.startSeq;
      assert.deepEqual(surfaceOp, { op: "replace", startSeq: seq, endSeq: seq });
      assert.deepEqual(sourceEventSeqs, [seq]);
      replaced.push(seq);
      nodes[nodes.indexOf(seq)] = ++this.seq;
      events.push({ type, data, seq: this.seq });
    },
  });
  return { replaced, events };
}

test("recall window on resume folds only older full recalls and preserves adjoining context", async t => {
  const { handlers } = setup(t, { recallWindow: 2 });
  const agent = agentFor("old-recalls");
  const profile = '<openviking-context source="session-start">\n<available-skills>tools</available-skills>\n</openviking-context>';
  const history = '<openviking-context source="session-history">\nlookup\n</openviking-context>';
  const mixed = recall([memory("mysql"), memory("redis")].join("\n"));
  const original = mixed.content[0].text;
  const other = { ...mixed, source: { kind: "plugin", plugin: "other", form: "recall" } };
  const { events, replaced } = recallSession(agent, [
    mixed, message(original), other,
    pluginMessage([profile, original, history].join("\n\n"), { form: "recall" }),
    recall(memory("second")), recall(memory("third")), recall(memory("fourth")),
    pluginMessage(profile, { form: "recall" }),
    recall('<memory uri="viking://user/existing" type="preferences" score="1.00" detail="uri" />'),
  ]);
  await handlers.get("agent/created")({ agent, source: "resume" });
  const enter = async () => ({ kind: "enter", messages: [message("ok")] });
  const step = () => handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
  await step();
  assert.deepEqual(replaced.sort(), [3, 4]);
  const folded = events[agent.session.surface.nodes[3]].data.content[0].text;
  assert.ok(folded.startsWith(profile + "\n\n") && folded.endsWith("\n\n" + history));
  assert.ok(folded.includes("viking://user/mysql") && folded.includes("viking://user/redis"));
  assert.doesNotMatch(folded, /Body of/);
  let reads = 0;
  agent.session.eventAt = seq => {
    reads++;
    return events[seq];
  };
  await step();
  assert.equal(reads, 0);
  assert.equal(replaced.length, 2);
});

test("recall window counts a new block once before the current model request", async t => {
  const { handlers } = setup(t, { recallWindow: 2 });
  const agent = agentFor("rolling");
  const { replaced } = recallSession(agent, [message("prior"), recall(memory("a")), recall(memory("b"))]);
  const reads = [];
  agent.session.readEvents = async seq => {
    reads.push(seq);
    return [agent.session.eventAt(seq)];
  };
  const enter = async () => ({ kind: "enter", messages: [message("which database?")], startsRequestSeries: true });
  globalThis.fetch = async () => Response.json({ status: "ok", result: { rendered: memory("c") + "\n" + memory("d") } });
  const result = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
  assert.equal(result.startsRequestSeries, true);
  assert.match(result.messages.at(-1).content[0].text, /Body of d/);
  assert.deepEqual(replaced, [1]);
  assert.deepEqual(reads, [2, 1]);
});

test("recall window retries a cancelled sweep and folds cited digests and scored fallback results", async t => {
  const { handlers } = setup(t, { recallWindow: 1 });
  const agent = agentFor("interrupted");
  const { replaced, events } = recallSession(agent, [
    message("start"),
    recall("OpenViking memory digest:\n- Use metric units (source: viking://user/metric)"),
    recall("- [memory 80%] viking://user/color\n- [memory 80%] indigo"),
    recall(memory("newest")),
    recall("Unknown format"),
    recall("- [skill 70%] viking://agent/skills/example"),
  ]);
  await handlers.get("agent/created")({ agent, source: "resume" });
  const abort = new AbortController();
  const enter = async () => ({ kind: "enter", messages: [message("ok")] });
  agent.session.readEvents = async seq => {
    if (seq === 1) abort.abort();
    return [events[seq]];
  };
  await handlers.get("agent/pre-step")({ agent, signal: abort.signal }, enter);
  assert.deepEqual(replaced, []);
  await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
  assert.deepEqual(replaced, [2, 1]);
  const pointers = events.slice(6).map(event => event.data.content[0].text).join("\n");
  assert.match(pointers, /viking:\/\/user\/color/);
  assert.match(pointers, /viking:\/\/user\/metric/);
  assert.doesNotMatch(pointers, /indigo|Use metric units/);
});

test("recall window accepts inline entries and leaves damaged envelopes untouched", async t => {
  const { handlers } = setup(t, { recallWindow: 1 });
  const agent = agentFor("inline");
  const inline = '<memory uri="viking://user/mysql" type="events">Uses MySQL</memory>';
  const { replaced, events } = recallSession(agent, [
    message("start"),
    recall(inline + '\n<memory uri="viking://user/redis" />'),
    recall(memory("broken") + "\nunrelated text\n</memory>"),
    recall("- [memory 80%] viking://user/color\nunknown data"),
    recall(memory("latest")),
  ]);
  await handlers.get("agent/created")({ agent, source: "resume" });
  const enter = async () => ({ kind: "enter", messages: [message("ok")] });
  await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
  assert.deepEqual(replaced, [1]);
  const pointers = events.at(-1).data.content[0].text;
  assert.ok(pointers.includes("viking://user/mysql") && pointers.includes("viking://user/redis"));
  assert.doesNotMatch(pointers, /Uses MySQL/);
});

test("default window retains ten full recalls and a partial sweep retries safely", async t => {
  const { handlers } = setup(t);
  const agent = agentFor("default-window");
  const recalls = Array.from({ length: 12 }, (_, i) => recall(memory("item-" + i)));
  const { replaced, events } = recallSession(agent, [message("start"), ...recalls]);
  const append = agent.session.append;
  agent.session.append = function (...args) {
    if (replaced.length === 1) throw new Error("interrupted write");
    return append.apply(this, args);
  };
  await handlers.get("agent/created")({ agent, source: "resume" });
  const enter = async () => ({ kind: "enter", messages: [message("ok")] });
  const step = () => handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
  await step();
  assert.deepEqual(replaced, [2]);
  agent.session.append = append;
  await step();
  assert.deepEqual(replaced, [2, 1]);
  const visible = agent.session.surface.nodes.map(seq => events[seq].data);
  assert.deepEqual(visible.slice(-10), recalls.slice(-10));
});

test("zero window, disabled recall and bypassed sessions skip folding", async t => {
  for (const input of [{ recallWindow: 0 }, { autoRecall: false, recallWindow: 1 }, { bypassSession: true, recallWindow: 1 }]) {
    await t.test(JSON.stringify(input), async t => {
      const { handlers } = setup(t, input);
      const agent = agentFor("disabled");
      const { replaced } = recallSession(agent, [message("start"), ...Array.from({ length: 11 }, () => recall(memory("old")))]);
      await handlers.get("agent/created")({ agent, source: "resume" });
      const enter = async () => ({ kind: "enter", messages: [message("ok")] });
      await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
      assert.deepEqual(replaced, []);
    });
  }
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
