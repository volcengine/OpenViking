import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import OpenViking from "../index.mjs";
import { loadConfig } from "../config.mjs";
import { registerMcpTools } from "../tools.mjs";

const schema = {
  type: "object", properties: { mode: { enum: ["a", "b"] }, payload: { type: "object" } },
  required: ["mode"], additionalProperties: true,
};
const catalog = [{ name: "server_probe", description: "Server-owned probe", inputSchema: schema }];
const result = { content: [{ type: "text", text: "probe result" }], structuredContent: { value: 3 } };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

async function fixture(t, patch = {}) {
  const directory = await mkdtemp(join(tmpdir(), "magpie-tools-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "ovcli.conf");
  const base = { url: "https://configured.example", api_key: "file-key", account: "account", user: "user" };
  const save = (value = {}) => writeFile(path, JSON.stringify({ ...base, ...value }));
  await save(patch);
  const env = { OPENVIKING_CLI_CONFIG_FILE: path };
  const readConfig = () => loadConfig(env);
  const calls = [];
  let respond = (message) => {
    if (message.method === "initialize") return { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    if (message.method === "tools/list") return { tools: catalog };
    if (message.method === "tools/call") return result;
  };
  const fetchImpl = async (url, init) => {
    if (init.method === "DELETE") return new Response(null, { status: 202 });
    init.signal.throwIfAborted();
    const message = JSON.parse(init.body);
    calls.push({ url, headers: new Headers(init.headers), message, signal: init.signal });
    const output = await respond(message, init);
    if (output instanceof Response) return output;
    if (!Object.hasOwn(message, "id")) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: message.id, result: output }, {
      headers: message.method === "initialize" ? { "mcp-session-id": "fixture-session" } : {},
    });
  };
  return { env, path, save, readConfig, calls, fetchImpl, setRespond(value) { respond = value; } };
}

const bridge = (f) => registerMcpTools(f.readConfig(), { readConfig: f.readConfig, fetchImpl: f.fetchImpl });

test("config is synchronous and MCP defaults on with no explicit opt-in", async (t) => {
  const f = await fixture(t);
  const cfg = f.readConfig();
  assert.equal(typeof cfg.then, "undefined");
  assert.equal(cfg.mcpEnabled, true);
  assert.equal(Object.hasOwn(cfg, "explicitMcpOptIn"), false);
  assert.equal(cfg.cliPath, f.path);
  await f.save({ plugin: { mcpEnabled: false } });
  assert.deepEqual(await bridge(f), {});
  await f.save({ plugin: { enabled: false } });
  assert.deepEqual(await bridge(f), {});
  assert.equal(f.calls.length, 0);
});

test("MCP handshake maps server schemas and preserves complete call results", async (t) => {
  const f = await fixture(t, {
    actor_peer_id: "configured-peer",
    extra_headers: {
      "X-Tenant": "tenant", authorization: "wrong", "X-API-Key": "wrong", "X-OpenViking-Actor-Peer": "wrong",
      "X-OpenViking-User": "wrong", "MCP-Protocol-Version": "wrong", "Mcp-Session-Id": "wrong",
    },
  });
  const tools = await bridge(f);
  assert.deepEqual(Object.keys(tools), ["server_probe"]);
  assert.deepEqual(tools.server_probe.args, schema);
  assert.equal(tools.server_probe.description, catalog[0].description);
  assert.deepEqual(f.calls.map(({ message }) => message.method), ["initialize", "notifications/initialized", "tools/list"]);
  assert.equal(f.calls[0].headers.get("mcp-session-id"), null);
  assert.equal(f.calls[0].headers.get("mcp-protocol-version"), "2025-06-18");
  assert.equal(f.calls[2].headers.get("mcp-protocol-version"), "2025-11-25");
  assert.equal(f.calls[2].headers.get("mcp-session-id"), "fixture-session");
  const args = { mode: "b", payload: { server: "owns validation" }, futureArgument: true };
  assert.deepEqual(await tools.server_probe.execute(args), result);
  assert.deepEqual(f.calls.at(-1).message.params, { name: "server_probe", arguments: args });
  for (const { url, headers } of f.calls) {
    assert.equal(url, "https://configured.example/mcp");
    assert.equal(headers.get("authorization"), "Bearer file-key");
    assert.equal(headers.get("x-api-key"), null);
    assert.equal(headers.get("x-openviking-user"), "user");
    assert.equal(headers.get("x-openviking-actor-peer"), "configured-peer");
    assert.equal(headers.get("x-tenant"), "tenant");
  }
});

test("paginated catalogs register every tool", async (t) => {
  const f = await fixture(t);
  f.setRespond((message) => message.method === "initialize" ? { protocolVersion: "2025-06-18" }
    : message.method === "tools/list" ? message.params.cursor
      ? { tools: [{ name: "next_tool", description: "Next page", inputSchema: schema }] }
      : { tools: catalog, nextCursor: "page-2" } : undefined);
  const tools = await bridge(f);
  assert.deepEqual(Object.keys(tools), ["server_probe", "next_tool"]);
  assert.deepEqual(f.calls.at(-1).message.params, { cursor: "page-2" });
});

for (const [mode, fields, expected] of [
  ["ldap", { ldap_username: "ldap-user", ldap_password: "ldap-password" }, `Basic ${Buffer.from("ldap-user:ldap-password").toString("base64")}`],
  ["oidc", { oidc_token: "oidc-token" }, "Bearer oidc-token"],
]) {
  test(`${mode} Authorization takes precedence over the configured API key`, async (t) => {
    const f = await fixture(t, { auth_mode: mode, ...fields, extra_headers: { Authorization: "wrong", "X-Tenant": "tenant" } });
    assert.equal(f.readConfig().extraHeaders.Authorization, expected);
    const tools = await bridge(f);
    await tools.server_probe.execute({ mode: "a" });
    for (const { headers } of f.calls) {
      assert.equal(headers.get("authorization"), expected);
      assert.equal(headers.get("x-openviking-user"), null);
      assert.equal(headers.get("x-tenant"), "tenant");
    }
  });
}

test("existing tools obey the global and MCP switches immediately and reload credentials", async (t) => {
  const f = await fixture(t);
  const tools = await bridge(f);
  for (const plugin of [{ enabled: false }, { magpie: { mcpEnabled: false } }]) {
    await f.save({ plugin });
    await assert.rejects(tools.server_probe.execute({ mode: "a" }), { code: "disabled" });
    assert.equal(f.calls.length, 3);
  }
  await f.save({ api_key: "rotated-longer-key", actor_peer_id: "rotated-peer" });
  f.setRespond((message, init) => {
    if (new Headers(init.headers).get("authorization") === "Bearer file-key") return new Response("revoked", { status: 401 });
    return message.method === "initialize" ? { protocolVersion: "2025-11-25" } : result;
  });
  await tools.server_probe.execute({ mode: "b" });
  assert.equal(f.calls.at(-1).headers.get("authorization"), "Bearer rotated-longer-key");
  assert.equal(f.calls.at(-1).headers.get("x-openviking-actor-peer"), "rotated-peer");
});

test("concurrent tool calls correlate replies and preserve MCP tool errors", async (t) => {
  const f = await fixture(t);
  const tools = await bridge(f);
  const pending = new Map();
  f.setRespond((message) => new Promise((resolve) => pending.set(message.params.arguments.mode, resolve)));
  const a = tools.server_probe.execute({ mode: "a" });
  const b = tools.server_probe.execute({ mode: "b" });
  await flush();
  const failure = { content: [{ type: "text", text: "Tool rejected argument" }], isError: true };
  pending.get("b")(failure);
  assert.deepEqual(await b, failure);
  pending.get("a")(result);
  assert.deepEqual(await a, result);
});

test("host cancellation reaches a tool request and errors do not leak server details", async (t) => {
  const f = await fixture(t);
  const tools = await bridge(f);
  f.setRespond((_message, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })));
  const controller = new AbortController();
  const request = tools.server_probe.execute({ mode: "a" }, { abort: controller.signal });
  await flush();
  controller.abort();
  await assert.rejects(request, { code: "cancelled" });
  f.setRespond((message) => Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "private-server-value" } }));
  await assert.rejects(tools.server_probe.execute({ mode: "b" }), { message: "OpenViking: unavailable" });
});

test("unavailable or malformed discovery fails open", async (t) => {
  for (const method of ["initialize", "tools/list"]) {
    const f = await fixture(t);
    f.setRespond((message) => {
      if (message.method === method) throw new Error("private-network-value");
      if (message.method === "initialize") return { protocolVersion: "2025-06-18" };
    });
    assert.deepEqual(await bridge(f), {});
  }
  const f = await fixture(t);
  f.setRespond((message) => message.method === "tools/list" ? { wrong: "catalog" } : {});
  assert.deepEqual(await bridge(f), {});
});

test("discovery has one total budget across initialize, notification and catalog", async (t) => {
  const f = await fixture(t, { timeout: 0.1 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.setRespond((message, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    if (message.method !== "tools/list") setTimeout(() => resolve({ protocolVersion: "2025-06-18" }), 40);
  }));
  const loading = bridge(f);
  await flush();
  t.mock.timers.tick(40);
  await flush();
  t.mock.timers.tick(40);
  await flush();
  assert.deepEqual(f.calls.map(({ message }) => message.method), ["initialize", "notifications/initialized", "tools/list"]);
  t.mock.timers.tick(20);
  assert.deepEqual(await loading, {});
  assert.equal(f.calls.at(-1).signal.aborted, true);
});

test("large configured timeouts cannot consume Magpie's 20 second load window", async (t) => {
  const f = await fixture(t, { timeout: 50 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.setRespond((_message, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })));
  const loading = bridge(f);
  await flush();
  t.mock.timers.tick(15000);
  assert.deepEqual(await loading, {});
});

test("plugin load with an invalid client file still starts model management", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, "invalid json");
  const previous = process.env.OPENVIKING_CLI_CONFIG_FILE;
  process.env.OPENVIKING_CLI_CONFIG_FILE = f.path;
  const started = Symbol.for("openviking.magpie-models.adapter.v1");
  const previousAdapter = globalThis[started];
  delete globalThis[started];
  t.after(async () => {
    await globalThis[started]?.();
    if (previousAdapter) globalThis[started] = previousAdapter;
    else delete globalThis[started];
    if (previous === undefined) delete process.env.OPENVIKING_CLI_CONFIG_FILE;
    else process.env.OPENVIKING_CLI_CONFIG_FILE = previous;
  });
  assert.deepEqual(await OpenViking({}, {}), { tool: {} });
  assert.equal(typeof globalThis[started], "function");
});
