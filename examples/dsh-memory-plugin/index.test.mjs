// First: the modules below read the home as they load.
import "./testing/temp-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "./index.mjs";
import { collectRecallImages } from "./recall-image.mjs";
import { listPending } from "./shared/pending-queue.mjs";

const INPUT = { endpoint: "http://127.0.0.1:1933", workspacePeer: false };
const message = text => ({ role: "user", content: [{ type: "text", text }], source: { kind: "user" } });
const effectCtx = () => {
  const disposers = [];
  return { disposers, effect(execute) { disposers.push(execute()); return async () => {}; } };
};

function setup(t, input = {}, services = {}) {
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
    get: key => (key === "openvikingMemory" ? provided : services[key]),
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

const image = attachmentId => ({ type: "image", attachment: { attachmentId } });
const imageEvent = (...content) => ({ type: "user/message", data: { ...message(""), content } });
const captured = requests => requests.filter(r => r.path.endsWith("/messages/batch")).flatMap(r => r.body.messages);

test("capture preserves text, multiple images and image-only turns in session order", async t => {
  const { handlers, requests } = setup(t, { captureAssistantTurns: false }, {
    attachments: {
      async readImage({ attachmentId }) {
        return { ref: { mediaType: "image/png" }, data: Uint8Array.of(attachmentId) };
      },
    },
  });
  const { session } = agentFor("photos");
  const first = { type: "text", text: "first" };
  const second = { type: "text", text: "second" };
  const send = handlers.get("session/event");
  send(session, { ...imageEvent(first, image(1), second, image(2)), time: 1000 });
  send(session, imageEvent(image(3)));
  send(session, imageEvent(first));
  send(session, { type: "compaction/start" });
  await handlers.get("session/flush")(session);
  const writes = captured(requests);
  const png = data => ({ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } });
  assert.deepEqual(writes.map(m => m.parts), [[first, png("AQ=="), second, png("Ag==")], [png("Aw==")], [first]]);
  assert.equal(writes[0].created_at, "1970-01-01T00:00:01.000Z");
  assert.ok(requests.at(-1).path.endsWith("/commit"));
});

test("a missing attachment drops only that image, never its text or other images", async t => {
  const { handlers, requests } = setup(t, {}, {
    attachments: {
      async readImage({ attachmentId }) {
        if (attachmentId === "gone") throw new Error("not found");
        return { ref: { mediaType: "image/jpeg" }, data: Uint8Array.of(255) };
      },
    },
  });
  const { session } = agentFor("missing");
  const text = { type: "text", text: "keep" };
  handlers.get("session/event")(session, imageEvent(image("gone"), text, image("ok")));
  handlers.get("session/event")(session, imageEvent(image("gone")));
  await handlers.get("session/flush")(session);
  assert.deepEqual(captured(requests).map(m => m.parts), [
    [text, { type: "image_url", image_url: { url: "data:image/jpeg;base64,/w==" } }],
  ]);
});

test("a retryable failure queues the image bytes without the DSH attachment reference", async t => {
  const { handlers } = setup(t, {}, {
    attachments: {
      async readImage() { return { ref: { mediaType: "image/webp" }, data: Uint8Array.of(1) }; },
    },
  });
  const { session } = agentFor("offline");
  globalThis.fetch = async () => new Response("unavailable", { status: 503 });
  handlers.get("session/event")(session, imageEvent(image("attachment-123")));
  await handlers.get("session/flush")(session);
  const pending = await listPending();
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].entry.payload.parts, [
    { type: "image_url", image_url: { url: "data:image/webp;base64,AQ==" } },
  ]);
});

test("only user images from accepted turns are read", async t => {
  const reads = [];
  const { handlers, requests, service } = setup(t, { captureFilters: ["d/^private/"], captureMode: "keyword" }, {
    attachments: {
      async readImage(ref) { reads.push(ref); },
    },
  });
  const { session } = agentFor("private");
  const send = handlers.get("session/event");
  const event = imageEvent({ type: "text", text: "remember this" }, image("secret"));
  send(session, imageEvent({ type: "text", text: "private remember" }, image("filtered")));
  send(session, imageEvent(image("no keyword")));
  for (const kind of ["tool", "plugin:other"]) {
    send(session, { ...event, data: { ...event.data, source: { kind } } });
  }
  service.setSessionPolicy(session.id, "read-only");
  send(session, event);
  await handlers.get("session/flush")(session);
  assert.deepEqual(reads, []);
  assert.ok(!JSON.stringify(requests).includes("secret"));
});

test("captureImages false keeps the text and never opens the attachment", async t => {
  const reads = [];
  const { handlers, requests } = setup(t, { captureImages: false }, {
    attachments: {
      async readImage(ref) { reads.push(ref); },
    },
  });
  const { session } = agentFor("text-only");
  const text = { type: "text", text: "caption" };
  handlers.get("session/event")(session, imageEvent(text, image("local")));
  await handlers.get("session/flush")(session);
  assert.deepEqual(reads, []);
  assert.deepEqual(captured(requests).map(m => m.parts), [[text]]);
});

test("image-only turns cannot bypass a required caption", async t => {
  const reads = [];
  const { handlers, requests } = setup(t, { captureFilters: ["k/^approved/"] }, {
    attachments: {
      async readImage(ref) { reads.push(ref); },
    },
  });
  const { session } = agentFor("approval");
  handlers.get("session/event")(session, imageEvent(image("private")));
  await handlers.get("session/flush")(session);
  assert.deepEqual(reads, []);
  assert.deepEqual(captured(requests), []);
});

test("pre-step supplies the recalled image on the first model request without a tool call", async t => {
  const uri = "viking://buckets/user/alice/memory/2026/12/23/d82a13df36cd8e84.jpg";
  const ref = { attachmentId: "sha256:" + "d".repeat(64), mediaType: "image/jpeg", width: 2, height: 2, bytes: 3 };
  const services = {
    attachments: {
      imageLimits: { maxImagesPerMessage: 2, maxImageBytes: 100, maxMessageImageBytes: 200, mediaTypes: ["image/jpeg"] },
      async saveImages(images) {
        assert.deepEqual(images, [{ data: Buffer.from([1, 2, 3]), mediaType: "image/jpeg" }]);
        return [ref];
      },
    },
    llm: { async resolveModelInfo(provider, model) {
      assert.deepEqual([provider, model], ["provider", "vision"]);
      return { inputModalities: ["text", "image"] };
    } },
  };
  const { handlers, service } = setup(t, { user: "alice", authMode: "trusted", apiKey: "test", peerId: "dsh", mcpEnabled: false }, services);
  const agent = agentFor("image-recall");
  agent.session.requestHeader = () => ({ config: { provider: "provider", model: "vision" } });
  const rendered = [
    '<memory uri="viking://user/bob/memories/entities/missing.md" detail="uri" />',
    '<memory uri="viking://user/alice/peers/dsh/memories/entities/architecture/ov.md" type="entities" detail="abstract">',
    `[external](https://example.org/pic.png) [other](${uri.replace("/alice/", "/bob/")})`,
    `[architecture](${uri}) [copy](${uri})`,
    '</memory>',
  ].join("\n");
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    calls.push(pathname);
    if (pathname === "/api/v1/content/download") {
      assert.equal(searchParams.get("uri"), uri);
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, "Bearer test");
      assert.equal(init.headers["X-OpenViking-User"], "alice");
      assert.equal(init.headers["X-OpenViking-Actor-Peer"], "dsh");
      return new Response(Buffer.from([1, 2, 3]));
    }
    return Response.json({ status: "ok", result: { rendered } });
  };
  const enter = async () => ({ kind: "enter", messages: [message("Show me the diagram")], startsRequestSeries: true });
  const decision = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
  assert.equal(decision.startsRequestSeries, true);
  const recalled = decision.messages.at(-1);
  assert.equal(recalled.source.form, "recall");
  assert.match(recalled.content[0].text, /display each image inline/);
  assert.deepEqual(recalled.content[1], { type: "image", attachment: ref });
  handlers.get("session/event")(agent.session, { type: "user/message", data: recalled });
  await handlers.get("session/flush")(agent.session);
  assert.deepEqual(calls, ["/api/v1/search/search", "/api/v1/content/download"]);
  service.setSessionPolicy(agent.session.id, "off");
  const off = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, async () => decision);
  assert.equal(off.messages.length, 1);
  assert.equal(calls.length, 2);
});

test("pre-step attaches distinct images across cards in recall order within DSH limits", async t => {
  const uris = Array.from({ length: 7 }, (_, i) =>
    `viking://buckets/user/alice/memory/2026/12/23/${String(i).padStart(16, "0")}.png`
  );
  const card = (name, ids) => [
    `<memory uri="viking://user/alice/memories/entities/maps/${name}.md" detail="abstract">`,
    ...ids.map(i => `[Image](${uris[i]})`),
    "</memory>",
  ].join("\n");
  const rendered = [card("first", [0, 1, 2]), card("second", [0, 3, 4, 5, 6])].join("\n");
  const { handlers } = setup(t, { mcpEnabled: false }, {
    llm: { async resolveModelInfo() { return { inputModalities: ["image"] }; } },
    attachments: {
      imageLimits: { maxImagesPerMessage: 3, maxImageBytes: 5, maxMessageImageBytes: 8, mediaTypes: ["image/png"] },
      async saveImages([{ data }]) {
        if (data[0] === 3) throw new Error("corrupt image");
        return [{ attachmentId: "sha256:" + String(data[0]).repeat(64), mediaType: "image/png", bytes: data.length, width: 1, height: 1 }];
      },
    },
  });
  const downloads = [];
  globalThis.fetch = async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname !== "/api/v1/content/download") return Response.json({ status: "ok", result: { rendered } });
    const id = uris.indexOf(searchParams.get("uri"));
    downloads.push(id);
    if (id === 0) await new Promise(resolve => setTimeout(resolve, 20));
    if (id === 1) return new Response(null, { status: 403 });
    return new Response(Buffer.alloc([2, 0, 3, 2, 4, 2, 2][id], id));
  };
  const agent = agentFor("multi-recall");
  agent.options = { provider: "test", model: "vision" };
  const decision = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: [message("Show all diagrams")] }));
  const [text, ...images] = decision.messages.at(-1).content;
  // Skip denied, corrupt and over-budget images. Stop downloading after three successes.
  assert.deepEqual(downloads, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(images.map(i => i.attachment.attachmentId), [0, 2, 5].map(id => "sha256:" + String(id).repeat(64)));
  assert.ok(text.text.includes(`1. ${uris[0]}\n2. ${uris[2]}\n3. ${uris[5]}`));
});

test("a stalled download cannot discard another image ready at the deadline", async t => {
  const deadline = new AbortController();
  const root = "viking://buckets/user/alice/memory/2026/12/23";
  const context = [
    "<openviking-context>",
    '<memory uri="viking://user/alice/memories/entities/diagram.md">',
    `[slow](${root}/1111111111111111.png) [ready](${root}/2222222222222222.png)`,
    "</memory>",
    "</openviking-context>",
  ].join("\n");
  const services = {
    llm: { async resolveModelInfo() { return { inputModalities: ["image"] }; } },
    attachments: {
      imageLimits: { maxImagesPerMessage: 2, maxImageBytes: 10, maxMessageImageBytes: 20, mediaTypes: ["image/png"] },
      async saveImages() {
        setImmediate(() => deadline.abort());
        return [{ attachmentId: "ready" }];
      },
    },
  };
  t.mock.method(globalThis, "fetch", url =>
    url.includes("1111111111111111") ? new Promise(() => {}) : Promise.resolve(new Response("ready")));
  const agent = agentFor("deadline");
  agent.options = { provider: "test", model: "vision" };
  const result = await collectRecallImages({ get: key => services[key] }, agent, { baseUrl: INPUT.endpoint }, context, deadline.signal);
  assert.deepEqual(result.map(image => image.attachment.attachmentId), ["ready"]);
});

test("unavailable or unrelated images leave text recall intact", async t => {
  const uri = "viking://buckets/user/alice/memory/2026/12/23/d82a13df36cd8e84.jpg";
  const card = '<memory uri="viking://user/alice/memories/entities/diagram.md" detail="abstract">';
  let downloads = 0, saves = 0;
  const { handlers } = setup(t, { mcpEnabled: false, timeoutMs: 1000 }, {
    attachments: {
      imageLimits: { maxImagesPerMessage: 1, maxImageBytes: 4, maxMessageImageBytes: 8, mediaTypes: ["image/jpeg"] },
      async saveImages() { saves++; throw new Error("invalid image"); },
    },
    llm: { async resolveModelInfo(_, model) {
      if (model === "slow") return new Promise(() => {});
      return { inputModalities: model === "text" ? ["text"] : ["image", "text"] };
    } },
  });
  const enter = async () => ({ kind: "enter", messages: [message("Find my diagram")] });
  const check = async (model, link, response) => {
    const agent = agentFor("fallback-" + model);
    agent.options = { provider: "provider", model };
    globalThis.fetch = async url => {
      if (new URL(url).pathname === "/api/v1/content/download") {
        downloads++;
        return response;
      }
      const rendered = [card, `Diagram [Image](${link})`, "</memory>"].join("\n");
      return Response.json({ status: "ok", result: { rendered } });
    };
    const decision = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
    const { content } = decision.messages.at(-1);
    assert.deepEqual(content.map(part => part.type), ["text"]);
    assert.ok(content[0].text.includes(link));
    assert.ok(!content[0].text.includes("images are attached"));
  };
  await check("text", uri);
  await check("foreign", uri.replace("/alice/", "/bob/"));
  await check("external", "https://example.org/diagram.jpg");
  // Keep the event loop alive while the adapter ignores the unref'ed abort timer.
  const watchdog = setTimeout(() => {}, 2000);
  try { await check("slow", uri); } finally { clearTimeout(watchdog); }
  assert.equal(downloads, 0);
  await check("denied", uri, new Response(null, { status: 403 }));
  await check("oversized", uri, new Response(Buffer.alloc(5)));
  assert.equal(saves, 0);
  await check("invalid", uri, new Response(Buffer.alloc(3)));
  assert.equal(downloads, 3);
  assert.equal(saves, 1);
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
