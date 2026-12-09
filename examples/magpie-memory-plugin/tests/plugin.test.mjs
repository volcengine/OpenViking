import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import test from "node:test";
import { injectContext, loadConfig, recallRequest, settleSession } from "../runtime.mjs";
import { registerMcpTools } from "../tools.mjs";
import { captureContext, flowPayload } from "../capture.mjs";
import { estimateTokens } from "../shared/profile-inject.mjs";
import { buildOvHeaders } from "../shared/ov-http.mjs";
import { connectionScope } from "../scope.mjs";

async function fixture(t, handler = () => ({ rendered: "viking://~/memories/preference.md\nUse TypeScript." }), profile = "") {
  const dir = await mkdtemp(join(tmpdir(), "ov-magpie-test-"));
  const calls = [];
  const profileCalls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const call = { path: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    const url = new URL(req.url, "http://fixture");
    if (url.pathname === "/mcp") {
      const result = call.body.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : call.body.method === "tools/list" ? { tools: [{ name: "find", description: "Find memory", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] }
          : { content: [{ type: "text", text: "Use TypeScript." }] };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: call.body.id, result })); return;
    }
    const profileRead = url.pathname === "/api/v1/content/read" && url.searchParams.get("uri")?.endsWith("/profile.md");
    if (!profileRead && !url.pathname.startsWith("/api/v1/search/") && !url.pathname.endsWith("/batch_set_tags")) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "ok", result: url.pathname === "/api/v1/system/status" ? { user: "test-user" } : [] })); return;
    }
    (profileRead ? profileCalls : calls).push(call);
    const result = profileRead ? (typeof profile === "function" ? await profile(call, res) : profile) : await handler(call, res);
    if (!res.writableEnded && !res.destroyed) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "ok", result }));
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await rm(dir, { recursive: true }); });
  const path = join(dir, "ovcli.conf");
  const config = { url: `http://127.0.0.1:${server.address().port}`, api_key: "test-secret", account: "test-account", user: "test-user" };
  const save = async (patch = {}) => writeFile(path, JSON.stringify({ ...config, ...patch,
    plugin: { ...patch.plugin, magpie: { autoCapture: false, dataDir: join(dir, "state"), ...patch.plugin?.magpie } },
  }));
  await save();
  return { dir, path, env: { OPENVIKING_CLI_CONFIG_FILE: path }, save, calls, profileCalls, config };
}

function context(patch = {}) {
  const reports = [];
  return { origin: "local", session: "fixture-session", agent: "fixture-agent", protocol: "chat", query: "Which language do I prefer?", signal: new AbortController().signal,
    report: (...args) => reports.push(args), reports, ...patch };
}
const body = () => ({ model: "test-model", stream: true, tools: [{ type: "function", function: { name: "test" } }],
  messages: [{ role: "user", content: "Which language do I prefer?" }] });

test("usage tracking defaults off and explicit environment values override host and file options", async (t) => {
  const f = await fixture(t);
  assert.equal((await loadConfig(f.env)).recallTrackUsage, false);
  await f.save({ plugin: { magpie: { recallTrackUsage: true } } });
  assert.equal((await loadConfig(f.env)).recallTrackUsage, true);
  assert.equal((await loadConfig({ ...f.env, OPENVIKING_RECALL_TRACK_USAGE: "false" }, { recallTrackUsage: true })).recallTrackUsage, false);
  assert.equal((await loadConfig({ ...f.env, OPENVIKING_RECALL_TRACK_USAGE: "true" }, { recallTrackUsage: false })).recallTrackUsage, true);
});

test("usage reports only delivered recall bodies once per anchored turn including replay", async (t) => {
  const kept = "viking://~/memories/kept.md", cut = "viking://~/memories/cut.md";
  let f;
  f = await fixture(t, async (call, res) => {
    if (call.path.endsWith("batch_set_tags")) {
      assert.deepEqual(call.body.tags, ["use_count+=1"]);
      assert.equal(call.body.mode, "append");
      assert.equal(call.body.recursive, false);
      const directory = join(f.dir, "state", "recall");
      const file = (await readdir(directory)).find(name => name.endsWith(".json"));
      const state = JSON.parse(await readFile(join(directory, file), "utf8"));
      assert.ok(Object.values(state.decisions).some(decision => Object.values(decision.usageTurns || {}).some(uris => uris.includes(kept))));
      res.statusCode = 503;
      return {};
    }
    return {
    rendered: `<memory uri="${kept}">Use TypeScript.</memory>\n<memory uri="${cut}" detail="uri"></memory>`,
    entries: [{ uri: kept }, { uri: cut }],
    };
  }, "Profile fact.");
  const cfg = await loadConfig(f.env, { recallTrackUsage: true, recallMaxTokens: 160 });
  const captured = captureContext(body(), context(), cfg);
  const scope = flowPayload(body(), captured.ctx, cfg, captured.conversation).scope;
  const first = await recallRequest(body(), context(), f.env, cfg);
  assert.match(JSON.stringify(first), /Use TypeScript/);
  await settleSession(scope);
  assert.deepEqual(f.calls.filter(c => c.path.endsWith("batch_set_tags")).map(c => c.body.uris),
    [["viking://user/test-user/memories/profile.md", kept]]);
  await Promise.all([recallRequest(body(), context(), f.env, cfg), recallRequest(body(), context(), f.env, cfg)]);
  await settleSession(scope);
  assert.equal(f.calls.filter(c => c.path.endsWith("batch_set_tags")).length, 1);
  const next = body();
  next.messages.push({ role: "assistant", content: "Okay" }, { role: "user", content: "Which language next?" });
  await recallRequest(next, context(), f.env, cfg);
  await settleSession(scope);
  assert.deepEqual(f.calls.filter(c => c.path.endsWith("batch_set_tags")).at(-1).body.uris, [kept]);
});

test("native MCP usage follows delivery, counts content and preserves best effort failures", { timeout: 5000 }, async (t) => {
  const uri = "viking://~/memories/tool.md", rule = "viking://~/memories/rule.md";
  let delivered = 0;
  let complete;
  const reportsDone = new Promise(resolve => { complete = resolve; });
  const f = await fixture(t, (call, res) => {
    assert.deepEqual(call.body.tags, ["use_count+=1"]);
    assert.equal(call.body.mode, "append");
    assert.equal(call.body.recursive, false);
    assert.equal(call.headers["x-openviking-actor-peer"], "configured-peer");
    assert.ok(delivered > 0);
    if (f.calls.length === 4) complete();
    res.statusCode = 503;
    return {};
  });
  await f.save({ actor_peer_id: "configured-peer", plugin: { magpie: { mcpEnabled: true, recallTrackUsage: true } } });
  const cfg = loadConfig(f.env);
  const tool = await registerMcpTools(cfg, { fetchImpl: async (_url, init) => {
    const message = JSON.parse(init.body);
    const name = message.params?.name, args = message.params?.arguments || {};
    const result = message.method === "tools/list" ? { tools: ["find", "read", "rule_search", "list"].map(name => ({ name, inputSchema: { type: "object" } })) }
      : name === "find" ? { content: [{ type: "text", text: `- [memory] ${uri}\n  Search fact.\n- [memory] viking://~/memories/pointer.md` }] }
      : name === "read" ? args.uri.endsWith("missing.md") ? { isError: true, content: [{ type: "text", text: "Not found" }] }
        : { content: [{ type: "text", text: "Read fact.\nSecond line." }] }
      : name === "rule_search" ? { content: [{ type: "text", text: `## [rule] Example\n\nConstraint:\nRule fact.\nCompiled Rule URI: ${rule}` }] }
      : name === "list" ? { content: [{ type: "text", text: "[file] listing.md - Listing fact.\n[file] pointer.md" }] } : {};
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  } });
  const ctx = { abort: new AbortController().signal };
  assert.match((await tool.find.execute({ query: "facts" }, ctx)).content[0].text, /Search fact/); delivered++;
  assert.equal((await tool.read.execute({ uri }, ctx)).content[0].text, "Read fact.\nSecond line."); delivered++;
  assert.match((await tool.rule_search.execute({ task_context: "deploy" }, ctx)).content[0].text, /Rule fact/); delivered++;
  await tool.list.execute({ uri: "viking://~/memories" }, ctx); delivered++;
  assert.equal((await tool.read.execute({ uri: "viking://~/memories/missing.md" }, ctx)).isError, true);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(tool.read.execute({ uri }, { abort: aborted.signal }), { code: "cancelled" });
  await reportsDone;
  assert.deepEqual(f.calls.filter(c => c.path.endsWith("batch_set_tags")).map(c => c.body.uris), [[uri], [uri], [rule], ["viking://~/memories/listing.md"]]);
});

test("model adapter traffic is native even when user nativeAgents is empty", async (t) => {
  const f = await fixture(t);
  const cfg = await loadConfig(f.env, { nativeAgents: [] });
  assert.ok(cfg.nativeAgents.includes("openviking-models"));
  const ctx = context({ agent: "openviking-models" });
  assert.equal(await recallRequest(body(), ctx, f.env, cfg), undefined);
  assert.equal(f.calls.length, 0);
  assert.equal(f.profileCalls.length, 0);
});

test("Magpie applies its defaults without changing shared plugin defaults", async (t) => {
  const f = await fixture(t);
  const cfg = await loadConfig(f.env);
  assert.equal(cfg.mcpEnabled, true);
  assert.equal(cfg.recallContextTimeoutMs, 2000);
  assert.equal(cfg.captureWithoutSession, false);
  await f.save({ plugin: { captureWithoutSession: true, magpie: { captureWithoutSession: false } } });
  assert.equal((await loadConfig(f.env)).captureWithoutSession, false);
  assert.equal((await loadConfig(f.env, { captureWithoutSession: true })).captureWithoutSession, true);
  await f.save({ plugin: { captureWithoutSession: true, magpie: { captureWithoutSession: null } } });
  assert.equal((await loadConfig(f.env)).captureWithoutSession, true);
  assert.equal((await loadConfig(f.env, { captureWithoutSession: false })).captureWithoutSession, false);
  assert.throws(() => loadConfig(f.env, { captureWithoutSession: "true" }), /invalid/);
  await f.save();
  assert.equal((await loadConfig(f.env, { recallContextTimeoutMs: 4500 })).recallContextTimeoutMs, 4500);
  await f.save({ plugin: { recallContextTimeoutMs: 700 } });
  assert.equal((await loadConfig(f.env)).recallContextTimeoutMs, 700);
  await f.save({ plugin: { recallMaxTokens: 900, magpie: { recallMaxTokens: 1200, recallContextTimeoutMs: 350 } } });
  const custom = await loadConfig(f.env);
  assert.equal(custom.recallMaxTokens, 1200);
  assert.equal(custom.recallContextTimeoutMs, 350);
  assert.equal(custom.recallMaxTokensConfigured, true);
});

test("configuration is read-only, file-pinned and reloaded after credential rotation", async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.path, "utf8");
  const cfg = await loadConfig({ ...f.env, OPENVIKING_API_KEY: "wrong-key", OPENVIKING_URL: "https://wrong.example", OPENVIKING_AUTH_MODE: "api_key" });
  assert.equal(buildOvHeaders(cfg).Authorization, "Bearer test-secret");
  assert.equal(buildOvHeaders(cfg)["X-OpenViking-User"], "test-user");
  assert.equal(cfg.baseUrl, f.config.url);
  assert.equal(await readFile(f.path, "utf8"), before);
  await f.save({ api_key: "rotated", user: "other-user" });
  assert.equal(buildOvHeaders(await loadConfig(f.env)).Authorization, "Bearer rotated");
  await writeFile(f.path, "broken");
  assert.throws(() => loadConfig(f.env), /invalid/);
});

test("missing/invalid configurations never use localhost or root credentials", async (t) => {
  const f = await fixture(t);
  assert.throws(() => loadConfig({ OPENVIKING_CLI_CONFIG_FILE: join(f.dir, "missing") }), /unconfigured/);
  for (const url of ["", "file:///tmp/x", "http://user:secret@localhost", "https://example.com?token=x"]) {
    await f.save({ url });
    assert.throws(() => loadConfig(f.env), /invalid/);
  }
  await f.save({ api_key: null, root_api_key: "never-use", gateway_token: "never-use" });
  assert.equal(buildOvHeaders(await loadConfig(f.env)).Authorization, undefined);
  assert.equal(f.calls.length, 0);
  await f.save({ api_key: "secret\ninvalid" });
  assert.throws(() => loadConfig(f.env), { message: "OpenViking: invalid" });
});

test("extra headers support gateways but cannot replace authentication or identity", async (t) => {
  const f = await fixture(t);
  await f.save({ extra_headers: { "X-Vault": "tenant", authorization: "wrong", "X-API-Key": "wrong-key", "X-OpenViking-User": "wrong" } });
  const cfg = await loadConfig(f.env);
  await recallRequest(body(), context(), f.env, cfg);
  assert.equal(f.calls[0].headers["x-vault"], "tenant");
  assert.equal(f.calls[0].headers.authorization, "Bearer test-secret");
  assert.equal(f.calls[0].headers["x-api-key"], undefined);
  assert.equal(f.calls[0].headers["x-openviking-user"], "test-user");
});

test("the CLI extra_header alias reaches the actual connection", async (t) => {
  const f = await fixture(t);
  await f.save({ extra_header: { "X-Tenant": "tenant-a" } });
  await recallRequest(body(), context(), f.env);
  assert.equal(f.calls[0].headers["x-tenant"], "tenant-a");
  await f.save({ extra_header: { "X-Tenant": "a" }, extra_headers: { "X-Tenant": "b" } });
  assert.throws(() => loadConfig(f.env), /invalid/);
});

test("changing a routing header cannot replay another tenant's recall", async (t) => {
  const f = await fixture(t, (call) => ({ rendered: `private memory for ${call.headers["x-tenant"]}` }));
  await f.save({ extra_headers: { "X-Tenant": "alice" } });
  const first = await recallRequest(body(), context(), f.env);
  assert.match(first.messages[0].content, /private memory for alice/);
  await f.save({ extra_headers: { "X-Tenant": "bob" } });
  const second = await recallRequest(body(), context(), f.env);
  assert.match(second.messages[0].content, /private memory for bob/);
  assert.doesNotMatch(second.messages[0].content, /private memory for alice/);
  assert.equal(f.calls.length, 2);
});

test("the first turn includes a stable profile even when search misses personal facts", async (t) => {
  let profile = "Frontend developer; Git email: person@example.test";
  const f = await fixture(t, () => ({ rendered: "Unrelated project context" }), (call) => {
    assert.equal(call.headers.authorization, "Bearer test-secret");
    assert.equal(call.headers["x-openviking-user"], "test-user");
    return profile;
  });
  const first = await recallRequest(body(), context(), f.env);
  assert.match(first.messages[0].content, /Frontend developer/);
  assert.match(first.messages[0].content, /person@example.test/);
  profile = "Changed profile must not rewrite model-visible history";
  assert.deepEqual(await recallRequest(body(), context(), f.env), first);
  const next = { ...body(), messages: [...body().messages, { role: "assistant", content: "Understood" }, { role: "user", content: "What is my email?" }] };
  const second = await recallRequest(next, context({ query: "What is my email?" }), f.env);
  assert.equal(second.messages[0].content, first.messages[0].content);
  assert.equal(f.profileCalls.length, 1);
  await f.save({ plugin: { magpie: { autoRecall: false } } });
  await recallRequest(body(), context({ session: "disabled-profile" }), f.env);
  assert.equal(f.profileCalls.length, 2, "flow profile injection is independent of semantic recall");
});

for (const greeting of ["你好", "hi"]) {
  test(`a short first turn (${greeting}) reads and replays the profile without semantic search`, async (t) => {
    let profile = "Frontend developer; Git email: person@example.test";
    const f = await fixture(t, undefined, () => profile);
    const firstBody = { ...body(), messages: [{ role: "user", content: greeting }] };
    const ctx = context({ query: greeting });
    const first = await recallRequest(firstBody, ctx, f.env);
    assert.match(first.messages[0].content, /person@example.test/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.profileCalls.length, 1);
    profile = "Changed profile must not replace the first snapshot";
    assert.deepEqual(await recallRequest(firstBody, context({ query: greeting }), f.env), first);
    const next = { ...firstBody, messages: [...firstBody.messages,
      { role: "assistant", content: "Hello" }, { role: "user", content: "What is my email?" }] };
    const second = await recallRequest(next, context({ query: "What is my email?" }), f.env);
    assert.equal(second.messages[0].content, first.messages[0].content);
    assert.equal(f.profileCalls.length, 1);
    assert.equal(f.calls.length, 1);
    await f.save({ plugin: { magpie: { autoRecall: false } } });
    assert.match(JSON.stringify(await recallRequest(firstBody, context({ query: greeting, session: "disabled" }), f.env)), /Changed profile/);
    assert.equal(f.profileCalls.length, 2);
    assert.equal(f.calls.length, 1, "autoRecall=false skips semantic retrieval");
  });
}

test("a failed short-first-turn profile read fails open and is not retried on replay", async (t) => {
  const f = await fixture(t, undefined, (_, res) => {
    res.statusCode = 503;
    res.end(JSON.stringify({ status: "error" }));
  });
  const greeting = { ...body(), messages: [{ role: "user", content: "hi" }] };
  const ctx = context({ query: "hi" });
  assert.equal(await recallRequest(greeting, ctx, f.env), undefined);
  assert.equal(ctx.reports[0][0], "empty");
  assert.equal(await recallRequest(greeting, context({ query: "hi" }), f.env), undefined);
  assert.equal(f.calls.length, 0);
  assert.equal(f.profileCalls.length, 1);
});

test("profile and search failures degrade independently", async (t) => {
  const failedProfile = await fixture(t, undefined, (_, res) => {
    res.statusCode = 404;
    res.end(JSON.stringify({ status: "error", error: { message: "profile not found" } }));
  });
  assert.match(JSON.stringify(await recallRequest(body(), context(), failedProfile.env)), /Use TypeScript/);
  const failedSearch = await fixture(t, (_, res) => {
    res.statusCode = 503;
    res.end(JSON.stringify({ status: "error" }));
  }, "Git email: person@example.test");
  assert.match(JSON.stringify(await recallRequest(body(), context(), failedSearch.env)), /person@example.test/);
});

test("recall calls the context API with one consistent identity and leaves input untouched", async (t) => {
  const f = await fixture(t);
  const input = body(), original = structuredClone(input), ctx = context();
  const output = await recallRequest(input, ctx, f.env);
  assert.deepEqual(input, original);
  assert.deepEqual(output.tools, original.tools);
  assert.equal(output.model, original.model);
  assert.equal(output.stream, original.stream);
  assert.match(output.messages.at(-1).content, /Use TypeScript/);
  assert.deepEqual(f.calls[0].body, { query: ctx.query, mode: "context", purpose: "coding", score_threshold: 0.35, dedup_turns: 5, session_id: `magpie-${connectionScope(loadConfig(f.env), ctx)}` });
  assert.equal(ctx.reports[0][0], "ready");
});

test("shared, forwarded and unknown callers cannot receive owner memories", async (t) => {
  const f = await fixture(t);
  for (const origin of ["gateway-key", "remote", "", undefined]) {
    const ctx = context({ origin });
    assert.equal(await recallRequest(body(), ctx, f.env), undefined);
    assert.deepEqual(ctx.reports, [["unbound", 0]]);
  }
  assert.equal(f.calls.length, 0);
  assert.ok(await recallRequest(body(), context({ origin: "magpie-key" }), f.env));
});

for (const protocol of ["chat", "responses", "anthropic", "gemini"]) {
  test(`${protocol}: preserves system context, multimodal/tool data and avoids duplicate injection`, () => {
    const input = {
      ...body(), instructions: "existing instructions", system: [{ type: "text", text: "existing", cache_control: { type: "ephemeral" } }],
      systemInstruction: { role: "system", parts: [{ text: "existing" }] },
      input: [{ type: "function_call_output", call_id: "c1", output: "result" }],
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "abc" } }, { text: "question" }] }],
    };
    if (protocol === "responses") { input.store = false; input.input.push({ role: "user", content: "question" }); }
    const original = structuredClone(input);
    const out = injectContext(input, protocol, "remembered");
    assert.ok(JSON.stringify(out).includes("remembered"));
    assert.deepEqual(out.tools, input.tools);
    if (protocol !== "responses") assert.deepEqual(out.input, input.input);
    if (protocol !== "gemini") assert.deepEqual(out.contents, input.contents);
    assert.deepEqual(input, original);
    assert.equal(injectContext(out, protocol, "remembered"), undefined);
    if (protocol === "anthropic") assert.deepEqual(out.system[0], original.system[0]);
  });
}

test("unsupported shapes and disabled/empty recall keep the request", async (t) => {
  assert.equal(injectContext({}, "unsupported", "memory"), undefined);
  assert.equal(injectContext({ instructions: [] }, "responses", "memory"), undefined);
  const f = await fixture(t, () => ({ rendered: "" }));
  const ctx = context();
  assert.equal(await recallRequest(body(), ctx, f.env), undefined);
  assert.deepEqual(ctx.reports, [["empty", 0]]);
  await f.save({ plugin: { magpie: { autoRecall: false } } });
  assert.equal(await recallRequest(body(), context(), f.env), undefined);
  assert.equal(f.calls.length, 1);
});

test("actor scope refuses an unreadable directory and honors an explicit peer", async (t) => {
  const f = await fixture(t);
  await f.save({ plugin: { magpie: { recallPeerScope: "actor" } } });
  assert.equal(await recallRequest(body(), context({ cwd: "/private/project" }), f.env), undefined);
  assert.equal(f.calls.length, 0);
  await f.save({ actor_peer_id: "my-project", plugin: { magpie: { recallPeerScope: "actor" } } });
  await recallRequest(body(), context(), f.env);
  assert.equal(f.calls[0].headers["x-openviking-actor-peer"], "my-project");
  assert.equal(f.calls[0].body.peer_scope, "actor");
});

test("upstream errors, invalid JSON and cancellation fail open without leaking private text", async (t) => {
  for (const status of [401, 403, 500]) {
    const f = await fixture(t, (_, res) => { res.writeHead(status); res.end("private test-secret"); });
    const ctx = context();
    assert.equal(await recallRequest(body(), ctx, f.env), undefined);
    assert.deepEqual(ctx.reports, [["empty", 0]]);
  }
  const f = await fixture(t, (_, res) => { res.end("not JSON test-secret"); });
  const ctx = context();
  assert.equal(await recallRequest(body(), ctx, f.env), undefined);
  assert.equal(JSON.stringify(ctx.reports).includes("test-secret"), false);
  const controller = new AbortController(); controller.abort();
  assert.equal(await recallRequest(body(), context({ signal: controller.signal }), f.env), undefined);
});

test("slow recall respects its timeout; redirects do not forward credentials", async (t) => {
  const slow = await fixture(t, () => new Promise((r) => setTimeout(() => r({ rendered: "late" }), 1100)));
  await slow.save({ plugin: { magpie: { recallContextTimeoutMs: 100 } } });
  assert.equal(await recallRequest(body(), context(), slow.env), undefined);
  const target = await fixture(t);
  const redirect = await fixture(t, (_, res) => { res.writeHead(302, { Location: target.config.url }); res.end(); });
  assert.equal(await recallRequest(body(), context(), redirect.env), undefined);
  assert.equal(target.calls.length, 0);
});

test("host cancellation discards completed search while profile is still pending", async (t) => {
  let searchReturned = false;
  const f = await fixture(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    searchReturned = true;
    return { rendered: '<memory uri="viking://~/memories/cancelled.md">Completed search memory</memory>',
      entries: [{ uri: "viking://~/memories/cancelled.md" }] };
  }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return "Late profile memory";
  });
  const ctx = context({ session: "", options: { gatewayTimeoutMs: 3000 }, signal: AbortSignal.timeout(500) });
  const cfg = loadConfig(f.env, { recallTrackUsage: true });
  const captured = captureContext(body(), ctx, cfg);
  const scope = flowPayload(body(), captured.ctx, cfg, captured.conversation).scope;
  assert.equal(await recallRequest(body(), ctx, f.env, cfg), undefined);
  await settleSession(scope);
  assert.ok(searchReturned);
  assert.equal(ctx.signal.aborted, true);
  assert.deepEqual(ctx.reports, [["unavailable", 0]]);
  assert.equal(f.calls.filter(call => call.path.endsWith("batch_set_tags")).length, 0);
});

test("host budget validation and elapsed setup time prevent requests below the HTTP minimum", async (t) => {
  const f = await fixture(t);
  for (const gatewayTimeoutMs of [undefined, "3000", 99, 30001, 1000.5, 100]) {
    const ctx = context({ session: "", options: { gatewayTimeoutMs } });
    assert.equal(await recallRequest(body(), ctx, f.env, undefined, performance.now() - 750), undefined);
    assert.deepEqual(ctx.reports, [["unavailable", 0]]);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.profileCalls.length, 0);
});

test("concurrent identities cannot share recalled results or credentials", async (t) => {
  const a = await fixture(t, () => ({ rendered: "memory-A" }));
  const b = await fixture(t, () => ({ rendered: "memory-B" }));
  await b.save({ api_key: "key-B", user: "user-B" });
  const [outA, outB] = await Promise.all([recallRequest(body(), context(), a.env), recallRequest(body(), context(), b.env)]);
  assert.match(outA.messages.at(-1).content, /memory-A/);
  assert.doesNotMatch(outA.messages.at(-1).content, /memory-B/);
  assert.match(outB.messages.at(-1).content, /memory-B/);
  assert.equal(b.calls[0].headers.authorization, "Bearer key-B");
});

test("actual Magpie Bun host loads package, runs recall and exposes working tools", {
  skip: !process.env.MAGPIE_PLUGIN_HOST,
}, async (t) => {
  const f = await fixture(t);
  await f.save({ plugin: { magpie: { mcpEnabled: true } } });
  const target = process.env.MAGPIE_PLUGIN_TARGET || fileURLToPath(new URL("..", import.meta.url));
  const child = spawn(process.env.BUN_BIN || "bun", [process.env.MAGPIE_PLUGIN_HOST], {
    env: { ...process.env, ...f.env, HOME: f.dir, XDG_CONFIG_HOME: join(f.dir, ".config"), OPENVIKING_MAGPIE_MODELS_DIR: join(f.dir, "models-state") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let id = 0, stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    const settle = pending.get(message.id);
    if (settle) { pending.delete(message.id); settle(message); }
  });
  t.after(() => { lines.close(); child.kill(); });
  const rpc = async (method, params) => {
    const key = ++id;
    const promise = new Promise((r) => pending.set(key, r));
    child.stdin.write(JSON.stringify({ id: key, method, params }) + "\n");
    let timer;
    try {
      const message = await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Magpie host timed out: ${stderr}`)), 10000);
      })]);
      assert.equal(message.error, undefined, JSON.stringify(message.error));
      return message.result;
    } finally { clearTimeout(timer); pending.delete(key); }
  };
  const spec = "openviking-test";
  const init = await rpc("init", { directory: f.dir, authPath: join(f.dir, "auth.json"), plugins: [
    { spec, target, gateway: join(target, "hooks.mjs"), options: { gatewayTimeoutMs: 1500, memoryEnabled: true, modelsEnabled: true } },
  ] });
  assert.equal(init.plugins[0].error, undefined, JSON.stringify(init));
  assert.equal(init.plugins[0].tools.length, 1);
  for (const protocol of ["chat", "responses", "anthropic", "gemini"]) {
    const wire = body();
    if (protocol === "responses") { wire.store = false; wire.input = [{ role: "user", content: "TypeScript?" }]; delete wire.messages; }
    if (protocol === "gemini") { wire.contents = [{ role: "user", parts: [{ text: "TypeScript?" }] }]; delete wire.messages; }
    const run = await rpc("gatewayRequest", { operation: "begin", body: wire,
      context: { origin: "local", session: "host-session", agent: "host-agent", protocol, query: "TypeScript?" } });
    assert.match(JSON.stringify(run.body), /Use TypeScript/);
    assert.deepEqual(run.body.tools, body().tools);
    await rpc("gatewayRequest", { operation: "close", id: run.id, token: run.token });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const run = await rpc("gatewayRequest", { operation: "begin", body: body(),
      context: { origin: "local", session: "", agent: "host-agent", protocol: "chat", query: "TypeScript?" } });
    assert.match(JSON.stringify(run.body), /Use TypeScript/);
    await rpc("gatewayRequest", { operation: "close", id: run.id, token: run.token });
  }
  const result = await rpc("tool", { spec, name: "find", args: { query: "TypeScript" }, ms: 5000 });
  assert.match(result.text, /Use TypeScript/);
  const states = await rpc("gatewayStates", {});
  assert.equal(states[spec].failures, 0);
  assert.equal(states[spec].lastOutcome, "ready");
});

function conversationWire(protocol, messages) {
  const stable = { model: "test-model", stream: true, tools: body().tools };
  if (protocol === "responses") return { ...stable, store: false, instructions: "stable instructions", input: messages };
  if (protocol === "gemini") return { ...stable, systemInstruction: { parts: [{ text: "stable instructions" }] }, contents: messages };
  return { ...stable, ...(protocol === "anthropic" ? { system: "stable instructions" } : {}), messages };
}
function userMessage(protocol, value) {
  return protocol === "gemini" ? { role: "user", parts: [{ text: value }] } : { role: "user", content: value };
}
function assistantMessage(protocol) {
  if (protocol === "gemini") return { role: "model", parts: [{ text: "answer" }] };
  if (protocol === "anthropic") return { role: "assistant", content: [{ type: "thinking", thinking: "reasoning", signature: "unchanged-signature" }, { type: "text", text: "answer" }] };
  return { role: "assistant", content: "answer" };
}
const messagesOf = (body, protocol) => body[protocol === "responses" ? "input" : protocol === "gemini" ? "contents" : "messages"];

for (const protocol of ["chat", "responses", "anthropic", "gemini"]) {
  test(`${protocol}: replay keeps old injections, system fields and tool continuations stable`, async (t) => {
    let version = 0;
    const f = await fixture(t, () => ({ rendered: `memory-${++version}` }));
    const first = conversationWire(protocol, [userMessage(protocol, "question one")]);
    const firstOut = await recallRequest(first, context({ protocol, query: "question one" }), f.env);
    const firstInjected = messagesOf(firstOut, protocol)[0];
    const secondMessages = [...messagesOf(first, protocol), assistantMessage(protocol), userMessage(protocol, "question two")];
    const second = conversationWire(protocol, secondMessages);
    const before = structuredClone(second);
    const secondOut = await recallRequest(second, context({ protocol, query: "question two" }), f.env);
    assert.deepEqual(messagesOf(secondOut, protocol)[0], firstInjected);
    assert.deepEqual(messagesOf(secondOut, protocol)[1], secondMessages[1]);
    assert.deepEqual(second, before);
    for (const key of ["system", "instructions", "systemInstruction", "model", "stream", "tools"]) assert.deepEqual(secondOut[key], second[key]);
    const retry = await recallRequest(second, context({ protocol, query: "question two" }), f.env);
    assert.deepEqual(retry, secondOut);
    assert.equal(version, 2);
    let tail;
    if (protocol === "gemini") tail = [{ role: "model", parts: [{ functionCall: { name: "test", args: {} } }] }, { role: "user", parts: [{ functionResponse: { name: "test", response: { result: "ok" } } }] }];
    else if (protocol === "responses") tail = [{ type: "function_call", call_id: "c1", name: "test", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "ok" }];
    else if (protocol === "anthropic") tail = [{ role: "assistant", content: [{ type: "tool_use", id: "c1", name: "test", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] }];
    else tail = [{ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "test", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: "ok" }];
    // A file/tool can quote OV documentation without claiming another plugin
    // has already injected this conversation.
    const quote = '<openviking-context source="quoted-documentation">example</openviking-context>';
    if (protocol === "gemini") tail[1].parts[0].functionResponse.response.result = quote;
    else if (protocol === "responses") tail[1].output = quote;
    else if (protocol === "anthropic") tail[1].content[0].content = quote;
    else tail[1].content = quote;
    const continuation = conversationWire(protocol, [...secondMessages, ...tail]);
    const continued = await recallRequest(continuation, context({ protocol, query: "question two" }), f.env);
    assert.equal(version, 2, "a tool continuation must not retrieve again");
    assert.deepEqual(messagesOf(continued, protocol).slice(-2), tail);
    assert.deepEqual(messagesOf(continued, protocol)[0], firstInjected);
  });
}

test("concurrent retries share one decision and later anchors preserve the flow recall cache", async (t) => {
  let count = 0;
  const f = await fixture(t, async () => { const n = ++count; await new Promise((r) => setTimeout(r, 30)); return { rendered: `fixed-${n}` }; });
  const first = body();
  const [a, b] = await Promise.all([recallRequest(first, context(), f.env), recallRequest(first, context(), f.env)]);
  assert.deepEqual(a, b);
  assert.equal(count, 1);
  const second = { ...first, messages: [...first.messages, { role: "assistant", content: "answer" }, first.messages[0]] };
  const next = await recallRequest(second, context(), f.env);
  assert.equal(count, 1);
  assert.deepEqual(next.messages[0], a.messages[0]);
  assert.match(next.messages[2].content, /fixed-1/);
  const files = await readdir(join(f.dir, "state", "recall"));
  const file = join(f.dir, "state", "recall", files.find((name) => name.endsWith(".json")));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(file, "utf8"), /test-secret|Which language do I prefer/);
});

test("separate host processes coordinate and replay the same private ledger", async (t) => {
  let count = 0;
  const f = await fixture(t, async () => { const n = ++count; await new Promise((r) => setTimeout(r, 50)); return { rendered: `process-memory-${n}` }; });
  const moduleUrl = new URL("../runtime.mjs", import.meta.url).href;
  const script = `import {recallRequest} from ${JSON.stringify(moduleUrl)};
    const out = await recallRequest(${JSON.stringify(body())}, ${JSON.stringify({ origin: "local", session: "process-session", agent: "fixture-agent", protocol: "chat", query: "question" })});
    process.stdout.write(JSON.stringify(out));`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, ...f.env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", error = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { error += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(error)));
    t.after(() => child.kill());
  });
  const [a, b] = await Promise.all([run(), run()]);
  assert.deepEqual(a, b);
  assert.match(a.messages[0].content, /process-memory-1/);
  assert.equal(count, 1);
  assert.deepEqual(await run(), a, "a restarted host must replay the saved decision");
  assert.equal(count, 1);
});

test("unknown histories, explicit auxiliary requests and stored Responses skip recall", async (t) => {
  const f = await fixture(t);
  const cases = [
    [{ ...body(), messages: [...body().messages, { role: "assistant", content: "unknown answer" }, { role: "user", content: "next" }] }, context()],
    [{ ...body(), metadata: { request_kind: "auxiliary" } }, context()],
    [{ model: "test-model", store: true, input: "question" }, context({ protocol: "responses" })],
    [{ model: "test-model", store: false, previous_response_id: "r1", input: "question" }, context({ protocol: "responses" })],
    [{ model: "test-model", store: false, input: [{ type: "item_reference", id: "r1" }] }, context({ protocol: "responses" })],
    [{ ...body(), messages: [{ role: "user", content: '<openviking-context source="gateway-recall">existing</openviking-context>' }] }, context()],
  ];
  for (const [wire, ctx] of cases) assert.equal(await recallRequest(wire, ctx, f.env), undefined);
  assert.equal(f.calls.length, 1, "flow starts recall before the ledger rejects unknown history");
});

test("connection rotation, agents and conversations isolate decisions; unrecognized cuts never match by text", async (t) => {
  let count = 0;
  const f = await fixture(t, () => ({ rendered: `isolated-${++count}` }));
  const first = body();
  await recallRequest(first, context(), f.env);
  await recallRequest(first, context({ session: "another-session" }), f.env);
  await recallRequest(first, context({ agent: "another-agent" }), f.env);
  assert.equal(count, 3);
  const next = { ...first, messages: [...first.messages, { role: "assistant", content: "answer" }, { role: "user", content: "next" }] };
  await f.save({ api_key: "rotated-key" });
  assert.equal(await recallRequest(next, context({ query: "next" }), f.env), undefined);
  assert.equal(count, 4);
  await recallRequest(first, context(), f.env);
  assert.equal(count, 5);
  const compacted = { ...first, messages: [{ role: "user", content: "summary of history" }, { role: "assistant", content: "ok" }, first.messages[0]] };
  assert.equal(await recallRequest(compacted, context(), f.env), undefined);
  const reset = { ...first, messages: [{ role: "user", content: "fresh context after reset" }] };
  assert.ok(await recallRequest(reset, context({ query: "fresh context after reset" }), f.env));
  assert.equal(count, 6);
});

test("empty and failed recalls are immutable; disabling new recall retains known history", async (t) => {
  let healthy = false;
  const f = await fixture(t, (_, res) => {
    if (!healthy) { res.writeHead(500); res.end(); return; }
    return { rendered: "new-turn-memory" };
  });
  const first = body();
  assert.equal(await recallRequest(first, context(), f.env), undefined);
  const failedCalls = f.calls.length;
  assert.ok(failedCalls > 0);
  healthy = true;
  assert.equal(await recallRequest(first, context(), f.env), undefined);
  assert.equal(f.calls.length, failedCalls);
  const second = { ...first, messages: [...first.messages, { role: "assistant", content: "answer" }, { role: "user", content: "second question" }] };
  const enhanced = await recallRequest(second, context({ query: "second question" }), f.env);
  assert.match(enhanced.messages[2].content, /new-turn-memory/);
  await f.save({ plugin: { magpie: { autoRecall: false } } });
  const third = { ...first, messages: [...second.messages, { role: "assistant", content: "another answer" }, { role: "user", content: "third question" }] };
  const replayed = await recallRequest(third, context({ query: "third question" }), f.env);
  assert.deepEqual(replayed.messages[2], enhanced.messages[2]);
  assert.equal(replayed.messages[4].content, "third question");
  assert.equal(f.calls.length, failedCalls + 1);
});

test("unreadable/corrupt state fails open before fetching or exposing new memory", async (t) => {
  const f = await fixture(t);
  await recallRequest(body(), context(), f.env);
  const dir = join(f.dir, "state", "recall");
  const file = (await readdir(dir)).find((name) => name.endsWith(".json"));
  await writeFile(join(dir, file), "invalid state");
  assert.equal(await recallRequest(body(), context(), f.env), undefined);
  assert.equal(f.calls.length, 1);
});

test("Pi Anthropic cache marker movement preserves recall anchors and original wire fields", async (t) => {
  const f = await fixture(t);
  const first = { model: "fixture", system: [{ type: "text", text: "Stable system", cache_control: { type: "ephemeral" } }], messages: [
    { role: "user", content: [{ type: "text", text: "Which language?", cache_control: { type: "ephemeral" } }] },
  ] };
  const firstCopy = structuredClone(first);
  const one = await recallRequest(first, context({ protocol: "anthropic", query: "Which language?" }), f.env);
  const next = { ...first, system: "Stable system", messages: [
    { role: "user", content: "Which language?" }, { role: "assistant", content: "Understood" },
    { role: "user", content: [{ type: "text", text: "Which framework?", cache_control: { type: "ephemeral", ttl: "1h" } }] },
  ] };
  const nextCopy = structuredClone(next);
  const ctx = context({ protocol: "anthropic", query: "Which framework?" });
  const two = await recallRequest(next, ctx, f.env);
  assert.equal(ctx.reports[0][0], "ready");
  assert.match(two.messages[0].content, /Use TypeScript/);
  assert.equal(one.messages[0].content.at(-1).text, two.messages[0].content.split("\n\n").at(-1));
  assert.deepEqual(two.system, next.system);
  assert.deepEqual(two.messages[2].content[0], next.messages[2].content[0]);
  assert.deepEqual(first, firstCopy); assert.deepEqual(next, nextCopy);
  assert.equal(f.calls.length, 2);
});

test("Anthropic normalization preserves semantic cache_control keys inside tool inputs", async () => {
  const { recallAnchors } = await import("../recall-ledger.mjs");
  const block = { type: "tool_use", id: "c", name: "configure", input: { cache_control: "business-value" } };
  const a = [{ role: "assistant", content: [{ ...block, cache_control: { type: "ephemeral" } }] }];
  const b = [{ role: "assistant", content: [block] }];
  assert.deepEqual(recallAnchors(a, {}, "anthropic"), recallAnchors(b, {}, "anthropic"));
  const changed = structuredClone(b); changed[0].content[0].input.cache_control = "changed-business-value";
  assert.notDeepEqual(recallAnchors(a, {}, "anthropic"), recallAnchors(changed, {}, "anthropic"));
});

test("a title exchange in resubmitted history cannot break recall or receive replayed memory", async (t) => {
  const f = await fixture(t);
  const first = body(); const one = await recallRequest(first, context(), f.env);
  const title = "<session>Review code\n<openviking-context>\nUtility-quoted context\n</openviking-context>\n</session>\n\nWrite the title in the predominant language of the session — a stray word or code token in another language doesn't change it, and neither does the English of these instructions.";
  const next = { ...first, messages: [...first.messages, { role: "assistant", content: "Understood" },
    { role: "user", content: title }, { role: "assistant", content: '{"title":"Review"}' }, { role: "user", content: "Which framework?" }] };
  const two = await recallRequest(next, context({ query: "Which framework?" }), f.env);
  assert.equal(two.messages[0].content, one.messages[0].content);
  assert.equal(two.messages[2].content, title);
  assert.match(two.messages[4].content, /Use TypeScript/);
  assert.equal(f.calls.length, 2);
});


test("recall excludes configured directories at the HTTP boundary", async (t) => {
  const excluded = "viking://~/memories/private";
  const f = await fixture(t, (call) => ({ rendered: call.body.exclude_uris?.includes(excluded)
    ? "Allowed context" : "Excluded private context" }));
  await f.save({ plugin: { magpie: { recallExcludeUris: [excluded] } } });
  const output = await recallRequest(body(), context(), f.env);
  assert.deepEqual(f.calls[0].body.exclude_uris, [excluded]);
  assert.match(output.messages[0].content, /Allowed context/);
  assert.doesNotMatch(output.messages[0].content, /Excluded private context/);
});

test("CJK profile and recall keep their own token budgets and replay their snapshots", async (t) => {
  const f = await fixture(t, () => ({ rendered: "回".repeat(400) }), "中".repeat(4000));
  await f.save({ plugin: { magpie: { profileTokenBudget: 2000, recallMaxTokens: 1000 } } });
  const first = await recallRequest(body(), context(), f.env);
  const text = first.messages[0].content;
  const profile = text.match(/<user-profile[^>]*>[\s\S]*?<\/user-profile>/)?.[0];
  assert.ok(profile?.includes("中"));
  assert.ok(estimateTokens(profile) <= 2000, `profile tokens: ${estimateTokens(profile)}`);
  // A profile larger than the recall budget no longer crowds recall out.
  assert.ok(estimateTokens(profile) > 1000);
  assert.equal(f.calls[0].body.max_tokens, 1000);
  assert.match(text, /回{400}/);
  await f.save({ plugin: { magpie: { profileTokenBudget: 1000, recallMaxTokens: 4000 } } });
  assert.deepEqual(await recallRequest(body(), context(), f.env), first);
  assert.equal(f.profileCalls.length, 1);
});


test("capture defaults on and preserves explicit file/host false", async (t) => {
  const f = await fixture(t);
  await f.save({ plugin: { magpie: { autoCapture: undefined } } });
  assert.equal((await loadConfig(f.env)).autoCapture, true);
  assert.equal((await loadConfig(f.env, { autoCapture: false })).autoCapture, false);
  for (const plugin of [{ autoCapture: false }, { magpie: { autoCapture: false } }]) {
    await f.save({ plugin }); assert.equal((await loadConfig(f.env)).autoCapture, false);
  }
});

test("sessionless full histories replay one decision across absent session representations", async (t) => {
  let memory = "First memory";
  const f = await fixture(t, () => ({ rendered: memory }));
  const messages = [{ role: "user", content: "Earlier" }, { role: "assistant", content: "Reply" }, { role: "user", content: "Latest question" }];
  for (const protocol of ["chat", "anthropic", "responses", "gemini"]) {
    const wire = protocol === "responses" ? { store: false, input: messages }
      : protocol === "gemini" ? { contents: messages.map(m => ({ role: m.role === "assistant" ? "model" : m.role, parts: [{ text: m.content }] })) }
      : { messages };
    memory = "First memory";
    const field = protocol === "responses" ? "input" : protocol === "gemini" ? "contents" : "messages";
    const first = { ...wire, [field]: wire[field].slice(0, 1) };
    await recallRequest(first, context({ protocol, session: "", query: "Earlier question" }), f.env);
    assert.match(JSON.stringify(await recallRequest(wire, context({ protocol, session: "", query: "Latest question" }), f.env)), /First memory/);
    memory = "Second memory";
    const out = await recallRequest(wire, context({ protocol, session: undefined, query: "Latest question" }), f.env);
    assert.match(JSON.stringify(out), /First memory/);
    assert.doesNotMatch(JSON.stringify(out), /Second memory/);
  }
  assert.equal(f.calls.length, 8);
  assert.equal((await readdir(join(f.dir, "state", "recall"))).filter((file) => file.endsWith(".json")).length, 4);
});

test("sessionless native ownership cannot suppress another agent", async (t) => {
  const f = await fixture(t);
  await f.save({ plugin: { magpie: { nativeAgents: ["native"] } } });
  assert.equal(await recallRequest(body(), context({ session: "", agent: "native" }), f.env), undefined);
  assert.ok(await recallRequest(body(), context({ session: "", agent: "ordinary" }), f.env));
  await f.save({ plugin: { bypassSession: true } });
  assert.equal(await recallRequest(body(), context({ session: "" }), f.env), undefined);
  assert.equal(f.calls.length, 1);
});


for (const status of [404, 422]) {
  test(`actor recall fails closed on HTTP ${status} without an unscoped fallback`, async (t) => {
    const f = await fixture(t, (_, res) => { res.writeHead(status); res.end(JSON.stringify({ error: { message: "unsupported peer_scope" } })); });
    await f.save({ actor_peer_id: "project", plugin: { magpie: { recallPeerScope: "actor" } } });
    assert.equal(await recallRequest(body(), context(), f.env), undefined);
    assert.deepEqual(f.calls.map((call) => call.path), ["/api/v1/search/search"]);
    assert.equal(f.calls[0].body.peer_scope, "actor");
    assert.equal(f.calls[0].headers["x-openviking-actor-peer"], "project");
  });
}

test("sessionless first-message anchors give independent conversations their own profile", async (t) => {
  const f = await fixture(t, () => ({ rendered: "" }), "Saved profile for each conversation");
  for (const content of ["First independent conversation", "Second independent conversation"]) {
    const wire = { messages: [{ role: "user", content }] };
    const result = await recallRequest(wire, context({ session: "", query: content }), f.env);
    assert.match(JSON.stringify(result), /Saved profile for each conversation/);
  }
  assert.equal(f.profileCalls.length, 2);
});


test("OIDC and LDAP authorization override API keys on actual flow recall", async (t) => {
  const f = await fixture(t);
  for (const [fields, authorization] of [
    [{ auth_mode: "oidc", api_key: "ignored-api-key", oidc_token: "fixture-jwt" }, "Bearer fixture-jwt"],
    [{ auth_mode: "ldap", api_key: "ignored-api-key", ldap_username: "alice", ldap_password: "p:a:ss" }, `Basic ${Buffer.from("alice:p:a:ss").toString("base64")}`],
  ]) {
    await f.save({ ...fields, extra_headers: { Authorization: "wrong", "X-API-Key": "wrong" } });
    const start = f.calls.length;
    assert.ok(await recallRequest(body(), context(), f.env));
    const requests = f.calls.slice(start);
    assert.ok(requests.length > 0);
    for (const call of requests) {
      assert.equal(call.headers.authorization, authorization);
      assert.equal(call.headers["x-api-key"], undefined);
      assert.equal(call.headers["x-openviking-user"], undefined);
    }
  }
});

test("profile and recall progress concurrently and preserve profile-first presentation", async (t) => {
  let releaseProfile;
  const recalled = new Promise((resolve) => { releaseProfile = resolve; });
  const f = await fixture(t, () => { releaseProfile(); return { rendered: "Recall finished independently" }; }, async () => {
    await recalled; return "Profile waited for recall";
  });
  const output = await recallRequest(body(), context(), f.env);
  const content = output.messages[0].content;
  assert.match(content, /Profile waited for recall/); assert.match(content, /Recall finished independently/);
  assert.ok(content.indexOf("Profile waited for recall") < content.indexOf("Recall finished independently"));
});

test("a repeated sessionless request keeps its first injected context", async (t) => {
  const f = await fixture(t, () => ({ rendered: "Memory for a sessionless retry" }), "Sessionless profile");
  const input = body();
  const first = await recallRequest(input, context({ session: "" }), f.env);
  assert.match(JSON.stringify(first), /Memory for a sessionless retry/);
  assert.deepEqual(await recallRequest(input, context({ session: "" }), f.env), first);
  assert.equal(f.calls.length, 1);
  assert.equal(f.profileCalls.length, 1);
});
