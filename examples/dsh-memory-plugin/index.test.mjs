// First: the modules below read the home as they load.
import "./testing/temp-home.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createImageRecall } from "./recall-image.mjs";
import { apply } from "./index.mjs";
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
  let provided = null, tool;
  apply({
    logger: { debug() {}, warn: line => warnings.push(line) },
    ...plugin,
    sessions,
    tools: { register(def) { tool = def; }, getAll: () => [{ name: "mcp__openviking__search" }, { name: "mcp__openviking__remember" }] },
    plugin() {},
    provide: (key, val) => { if (key === "openvikingMemory") provided = val; },
    get: key => (key === "openvikingMemory" ? provided : services[key]),
    set: (key, val) => { if (key === "openvikingMemory") provided = val; },
    on: (name, handler) => handlers.set(name, handler),
  }, { ...INPUT, ...input });
  return { handlers, requests, warnings, plugin, sessions, service: provided, tool };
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

test("disabling capture skips both text and image attachments", async t => {
  const reads = [];
  const { handlers, requests } = setup(t, { autoCapture: false }, {
    attachments: {
      async readImage(ref) { reads.push(ref); },
    },
  });
  const { session } = agentFor("capture-off");
  handlers.get("session/event")(session, imageEvent({ type: "text", text: "caption" }, image("local")));
  await handlers.get("session/flush")(session);
  assert.deepEqual(reads, []);
  assert.deepEqual(captured(requests), []);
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

const idsFrom = text => [...new Set(text.match(/img_[0-9a-f]{12}/g) || [])];
const root = "viking://buckets/user/alice/memory/2026/12/23/";
const uri = root + "d82a13df36cd8e84.jpg";
const secondUri = root + "7777777777777777.jpg";
const card = "viking://user/alice/peers/dsh/memories/entities/design/overview.md";
const context = [
  '<memory uri="viking://user/bob/memories/entities/missing.md" detail="uri" />',
  `<memory uri="${card}" type="entities" detail="abstract">`,
  `[external](https://example.org/pic.png) [other](${uri.replace("/alice/", "/bob/")})`,
  `[architecture](${uri}) [copy](${uri}) [second](${secondUri})`,
  '</memory>',
].join("\n");
const ref = { attachmentId: "sha256:" + "d".repeat(64), mediaType: "image/jpeg", width: 2, height: 2, bytes: 3 };

test("older hosts retain text and read guidance without advertising an unavailable gallery", async t => {
  const { handlers, tool, service } = setup(t, { user: "alice", authMode: "trusted", apiKey: "test" });
  const agent = agentFor("image-recall");
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(new URL(url).pathname);
    return Response.json({ status: "ok", result: { rendered: context } });
  };
  const enter = async () => ({ kind: "enter", messages: [message("Show me the diagram")], startsRequestSeries: true });
  const decision = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, enter);
  const recalled = decision.messages.at(-1);
  assert.equal(tool, undefined);
  assert.equal(decision.startsRequestSeries, true);
  assert.equal(recalled.source.form, "recall");
  assert.deepEqual(recalled.content.map(p => p.type), ["text"]);
  const text = recalled.content[0].text;
  assert.match(text, /mcp__openviking__read/);
  assert.doesNotMatch(text, /ov-images/);
  assert.equal(idsFrom(text).length, 0);
  handlers.get("session/event")(agent.session, { type: "user/message", data: recalled });
  await handlers.get("session/flush")(agent.session);
  await handlers.get("agent/turn-stopping")({ agent, turn: 1 });
  assert.deepEqual(calls, ["/api/v1/search/search"]);
  service.setSessionPolicy(agent.session.id, "off");
  const off = await handlers.get("agent/pre-step")({ agent, signal: new AbortController().signal }, async () => decision);
  assert.equal(off.messages.length, 1);
});

function imageHarness(t, overrides = {}) {
  const downloads = [], published = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, init) => {
    downloads.push(new URL(url).searchParams.get("uri"));
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer test");
    assert.equal(init.headers["X-OpenViking-User"], "alice");
    assert.equal(init.headers["X-OpenViking-Actor-Peer"], "dsh");
    return new Response(Buffer.from([1, 2, 3]));
  };
  const attachments = {
    imageLimits: { maxImagesPerMessage: 2, maxImageBytes: 5, maxMessageImageBytes: 8, mediaTypes: ["image/jpeg"] },
    async saveImages() { return [ref]; },
  };
  const agent = agentFor("images");
  const cfg = {
    baseUrl: INPUT.endpoint, sendIdentityHeaders: true, user: "alice", apiKey: "test", peerId: "dsh", timeoutMs: 1000,
  };
  const images = createImageRecall({ get: () => attachments }, () => cfg, overrides.enabled ?? (() => true),
    (session, type, data) => {
      assert.equal(session, agent.session);
      assert.equal(type, "plugin:openviking/images");
      published.push(data);
    });
  const note = images.candidatesFor(agent.session, context);
  assert.match(note, /ov-images/);
  const ids = idsFrom(note);
  assert.equal(ids.length, 2);
  const finish = async (requested, extra = {}) => {
    const text = requested ? "Here.\n```ov-images\n" + JSON.stringify(requested) + "\n```" : "Text only.";
    images.onMessage(agent.session, { turn: 1, message: { content: [{ type: "text", text }] }, ...extra });
    await images.endTurn({ agent, turn: extra.turn ?? 1 });
  };
  return { agent, images, ids, finish, downloads, published };
}

test("display is session-scoped, separate from inspecting, and deduplicates repeated IDs", async t => {
  const { agent, images, ids, finish, downloads, published } = imageHarness(t);
  const text = "```ov-images\n" + JSON.stringify(ids) + "\n```";
  const other = agentFor("other");
  images.onMessage(other.session, { turn: 1, message: { content: [{ type: "text", text }] } });
  await images.endTurn({ agent: other, turn: 1 });
  await finish(ids, { interrupted: true });
  await finish(ids, { message: { content: [{ type: "text", text }, { type: "tool-call" }] } });
  await finish();
  assert.deepEqual(published, []);
  assert.deepEqual(downloads, []);
  await finish([uri, ids[1], ids[1], "unknown"]);
  assert.deepEqual(downloads, [secondUri]);
  assert.deepEqual(published, [{ turn: 1, images: [ref] }]);
  images.reset(agent.session);
  await finish(ids);
  assert.equal(downloads.length, 1);
});

test("follow-ups identify previously shown images and still allow explicit redisplay", async t => {
  const { agent, images, ids, finish, published } = imageHarness(t);
  const recall = () => images.candidatesFor(agent.session, context);
  const shown = "Already shown in this session: ";
  assert.equal(recall().includes(shown), false);
  await finish([ids[0]]);
  const note = recall();
  assert.ok(note.includes(shown + ids[0]));
  assert.ok(!note.includes(shown + ids[1]));
  assert.ok(!images.candidatesFor(agentFor("other").session, context).includes(shown));

  const hit = "- [memory 87%] " + card + "\n    [Diagram](" + uri + ")";
  for (const source of ["search", "find"]) {
    assert.ok(images.candidatesFor(agent.session, hit, source).includes(shown + ids[0]));
  }
  const inspected = images.candidatesFor(agent.session, "", "read", { uri }, [
    { type: "text", text: "Source: " + uri }, { type: "image", attachment: ref },
  ]);
  assert.ok(inspected.includes(shown + ids[0]));
  await finish(undefined, { turn: 2 });
  assert.ok(recall().includes(shown + ids[0]));
  await finish([ids[0]], { turn: 3 });
  assert.deepEqual(published.map(x => x.turn), [1, 3]);
  images.reset(agent.session);
  assert.ok(!recall().includes(shown));
});

test("inspection and failed downloads do not count as displaying an image", async t => {
  const { agent, images, ids, finish, published } = imageHarness(t);
  images.candidatesFor(agent.session, "", "read", { uri }, [
    { type: "text", text: "Source: " + uri }, { type: "image", attachment: ref },
  ]);
  await finish();
  assert.doesNotMatch(images.candidatesFor(agent.session, context), /Already shown/);
  globalThis.fetch = async url => url.includes("77777777") ? new Response(null, { status: 404 }) : new Response("ok");
  await finish(ids, { turn: 2 });
  assert.deepEqual(published[0].images, [ref]);
  const note = images.candidatesFor(agent.session, context);
  assert.ok(note.includes("Already shown in this session: " + ids[0]));
  assert.ok(!note.includes("Already shown in this session: " + ids[1]));
});

test("read-only, display-only and read plus display are independent", async t => {
  const { agent, images, ids, finish, downloads, published } = imageHarness(t);
  const inspect = () => images.afterTool(
    { name: "mcp__openviking__read", arguments: { uris: [uri, secondUri] }, agent },
    { content: [{ type: "text", text: `=== ${uri} ===` }, { type: "image", attachment: ref },
      { type: "text", text: `=== ${secondUri} ===` }, { type: "text", text: "missing" }] },
    { kind: "accept" });
  assert.deepEqual(inspect(), { kind: "accept" });
  await finish();
  assert.deepEqual(published, []);
  inspect();
  await finish([ids[0]]);
  assert.deepEqual(downloads, []);
  assert.deepEqual(published[0].images, [ref]);
  await finish([ids[0]]);
  assert.deepEqual(downloads, [uri]);
});

test("a direct bucket read can supply the first display candidate without a second download", async t => {
  const { agent, images, ids, finish, downloads, published } = imageHarness(t);
  images.reset(agent.session);
  const read = (requested, label) => images.afterTool(
    { name: "mcp__openviking__read", arguments: { uri: requested }, agent },
    { content: [{ type: "text", text: "Source: " + label }, { type: "image", attachment: ref }] },
    { kind: "accept" });
  assert.deepEqual(read(uri, secondUri), { kind: "accept" });
  const other = uri.replace("/alice/", "/bob/");
  assert.deepEqual(read(other, other), { kind: "accept" });
  assert.deepEqual(read(card, card), { kind: "accept" });
  const decision = read(uri, uri);
  assert.deepEqual(idsFrom(decision.additionalContexts[0].content[0].text), [ids[0]]);
  assert.deepEqual(published, []);
  await finish([ids[0]]);
  assert.deepEqual(downloads, []);
  assert.deepEqual(published[0].images, [ref]);
});

test("personal resources require a successful read in this turn and cannot trigger downloads", async t => {
  const { agent, images, finish, downloads, published } = imageHarness(t);
  const uri = "viking://user/alice/resources/inbox/dashboard.jpg";
  const read = (url, result) => images.afterTool(
    { name: "mcp__openviking__read", arguments: { uri: url }, agent },
    { content: [{ type: "text", text: "Source: " + url }, { type: "image", attachment: ref }], ...result },
    { kind: "accept" });
  assert.equal(images.candidatesFor(agent.session, context.replaceAll(secondUri, uri).replaceAll(root, "https://invalid/")), "");
  assert.deepEqual(read(uri, { isError: true }), { kind: "accept" });
  assert.deepEqual(read(uri.replace("/alice/", "/bob/")), { kind: "accept" });
  assert.deepEqual(read(uri.replace("user/alice/", "")), { kind: "accept" });
  const ids = idsFrom(read(uri).additionalContexts[0].content[0].text);
  assert.equal(ids.length, 1);
  await finish(ids);
  assert.deepEqual(published[0].images, [ref]);
  await finish(ids);
  assert.deepEqual(published[1].images, []);
  assert.deepEqual(downloads, []);
});

test("display skips unavailable or oversized originals and respects cancellation", async t => {
  let enabled = true;
  const { ids, finish, published } = imageHarness(t, { enabled: () => enabled });
  globalThis.fetch = async url => url.includes("77777777") ? new Response(null, { status: 403 }) : new Response(Buffer.alloc(6));
  await finish(ids);
  assert.deepEqual(published[0].images, []);
  enabled = false;
  await finish(ids);
  assert.equal(published.length, 1);
});

test("a slow download does not discard another image ready at the deadline", async t => {
  const { ids, finish, published } = imageHarness(t);
  globalThis.fetch = url => url.includes("77777777") ? new Promise(() => {}) : Promise.resolve(new Response("ok"));
  const watchdog = setTimeout(() => {}, 2000);
  try { await finish(ids); } finally { clearTimeout(watchdog); }
  assert.deepEqual(published[0].images, [ref]);
});

test("search, find and read share IDs, keep descriptions and require a separate display request", async t => {
  const agent = agentFor("manual-search");
  const { images } = imageHarness(t);
  const card = "viking://user/alice/memories/entities/design/overview.md";
  const image = "viking://buckets/user/alice/memory/2026/12/23/1111111111111111.png";
  const other = image.replace(/1{16}/, "2222222222222222");
  const hit = "- [memory 87%] " + card + " (size=230 bytes)\n    [System overview](" + image + ")";
  const list = "Found 2 item(s):\n\n" + hit + "\n- [resource 71%] viking://resources/doc\n    [Image](" + other + ")";
  const downloads = [];
  globalThis.fetch = async url => {
    downloads.push(new URL(url).searchParams.get("uri"));
    return new Response("a");
  };
  async function collect(name, args, text, decision = { kind: "accept" }) {
    const result = { content: [{ type: "text", text }] };
    const out = images.afterTool({ agent, name, arguments: args }, result, decision);
    assert.equal(result.content[0].text, text);
    const msg = out.additionalContexts?.at(-1);
    if (!msg) return [];
    assert.equal(msg.source.kind, "plugin:openviking-memory");
    assert.match(msg.content[0].text, /ambiguous\/missing descriptions/);
    return idsFrom(msg.content[0].text);
  }
  const ids = await collect("mcp__openviking__find", {}, list);
  assert.equal(ids.length, 1);
  assert.deepEqual(await collect("mcp__openviking__search", { mode: "list" }, list), ids);
  assert.deepEqual(await collect("mcp__openviking__read", { uri: card }, "[Image](" + image + ")"), ids);
  const both = await collect("mcp__openviking__read", { uris: [card, card + "2"] },
    "=== " + card + " ===\n[Image](" + image + ")\n\n=== " + card + "2 ===\n[Image](" + other + ")");
  assert.deepEqual(both.slice(0, 1), ids);
  assert.equal(both.length, 2);
  assert.deepEqual(await collect("mcp__other__find", {}, list), []);
  assert.deepEqual(await collect("mcp__openviking__find", {}, list, { kind: "block" }), []);
  assert.deepEqual(await collect("mcp__openviking__find", {}, list.replace("/alice/memories", "/bob/memories")), []);
  assert.deepEqual(await collect("mcp__openviking__find", {}, list, { kind: "accept", content: [] }), []);
  assert.deepEqual(downloads, []);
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
