import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import { createOpenVikingMcpProxy } from "../agent-hook-plugin/lib/mcp-proxy-core.mjs";
import { readRequestBody } from "./testing/support.mjs";

function jsonRpc(id, result = {}) {
  return { jsonrpc: "2.0", id, result };
}

function sseMessage(obj, lineEnding = "\r\n") {
  return `event: message${lineEnding}data: ${JSON.stringify(obj)}${lineEnding}${lineEnding}`;
}

/**
 * Run `fn` against a real HTTP upstream on loopback.
 *
 * Unlike the mock in testing/support.mjs this one reads each request body
 * before the handler runs: the proxy's contract is mostly about what it puts
 * in a JSON-RPC envelope, so every case here needs the body.
 */
async function withServer(handler, fn) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const entry = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: await readRequestBody(req),
    };
    requests.push(entry);
    await handler(req, res, entry);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    return await fn({ url: `http://127.0.0.1:${port}/mcp`, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeProxy({
  url,
  fetchImpl,
  configOverrides = {},
  localToolProvider,
  readConfig,
  defaultHistorySession,
} = {}) {
  const out = [];
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      out.push(chunk.toString("utf-8"));
      callback();
    },
  });
  const proxy = createOpenVikingMcpProxy({
    stdout,
    fetchImpl,
    readConfig: readConfig || (() => ({
      mcpUrl: url,
      apiKey: "test-key",
      account: "default",
      user: "zeus",
      sendIdentityHeaders: true,
      peerId: "peer-a",
      userAgent: "openviking-memory-test/9.9.9",
      timeoutMs: 5000,
      debug: false,
      debugLogPath: "",
      credentialSource: "test",
      credentialPath: "",
      watchedPaths: [],
      ...configOverrides,
    })),
    loggerFactory: () => ({ log() {}, logError() {} }),
    localToolProvider,
    defaultHistorySession,
  });
  return {
    proxy,
    out,
    async messages() {
      await new Promise((resolve) => setImmediate(resolve));
      return out.join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

for (const [label, lineEnding] of [["CRLF", "\r\n"], ["LF", "\n"], ["CR", "\r"]]) {
  test(`captures initialize session id and forwards ${label} SSE JSON-RPC response`, async () => {
    await withServer((_req, res, entry) => {
      assert.equal(entry.method, "POST");
      assert.equal(entry.headers.authorization, "Bearer test-key");
      assert.equal(entry.headers["x-openviking-account"], "default");
      assert.equal(entry.headers["x-openviking-user"], "zeus");
      assert.equal(entry.headers["x-openviking-actor-peer"], "peer-a");
      assert.equal(entry.headers["user-agent"], "openviking-memory-test/9.9.9");
      assert.equal(entry.headers["mcp-protocol-version"], "2025-06-18");
      assert.equal(entry.headers["mcp-session-id"], undefined);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "mcp-session-id": "sid-1",
      });
      res.end(`: keepalive${lineEnding}${sseMessage(jsonRpc(1, { protocolVersion: "2025-06-18" }), lineEnding)}`);
    }, async ({ url, requests }) => {
      const { proxy, messages } = makeProxy({ url });
      await proxy.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      });
      assert.deepEqual(await messages(), [jsonRpc(1, { protocolVersion: "2025-06-18" })]);
      assert.equal(requests.length, 1);
    });
  });
}

test("never forwards the client's un-negotiated protocol version header", async () => {
  await withServer((_req, res, entry) => {
    // Strict upstreams 400 on unsupported MCP-Protocol-Version before
    // negotiation runs, so the header must stay on a proxy-known version
    // even when the client asks for a newer spec (Trae sends 2025-11-25).
    assert.equal(entry.headers["mcp-protocol-version"], "2025-06-18");
    res.writeHead(200, {
      "content-type": "application/json",
      "mcp-session-id": "sid-np",
    });
    if (entry.body.method === "initialize") {
      res.end(JSON.stringify(jsonRpc(entry.body.id, { protocolVersion: "2025-06-18" })));
      return;
    }
    res.end(JSON.stringify(jsonRpc(entry.body.id, { tools: [] })));
  }, async ({ url, requests }) => {
    const { proxy } = makeProxy({ url });
    await proxy.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    await proxy.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(requests.length, 2);
    // The initialize body still carries the client's ask end-to-end; only the
    // transport header is pinned until the server negotiates.
    assert.equal(requests[0].body.params.protocolVersion, "2025-11-25");
  });
});

test("adopts the server-negotiated protocol version for subsequent requests", async () => {
  await withServer((_req, res, entry) => {
    if (entry.body.method === "initialize") {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "sid-nv",
      });
      res.end(JSON.stringify(jsonRpc(entry.body.id, { protocolVersion: "2025-03-26" })));
      return;
    }
    assert.equal(entry.headers["mcp-protocol-version"], "2025-03-26");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, { tools: [] })));
  }, async ({ url, requests }) => {
    const { proxy } = makeProxy({ url });
    // Client asks 2025-06-18 but the server negotiates down: follow-up
    // requests must carry the response's version, not the request's.
    await proxy.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    await proxy.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(requests.length, 2);
  });
});

test("forwards notifications and writes no stdout for HTTP 202", async () => {
  await withServer((_req, res, entry) => {
    assert.equal(entry.body.method, "notifications/initialized");
    res.writeHead(202, { "content-type": "application/json" });
    res.end("");
  }, async ({ url }) => {
    const { proxy, messages } = makeProxy({ url });
    await proxy.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.deepEqual(await messages(), []);
  });
});

test("uses independent POST requests for concurrent calls", async () => {
  await withServer(async (_req, res, entry) => {
    const delay = entry.body.id === 1 ? 50 : 5;
    await new Promise((resolve) => setTimeout(resolve, delay));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, { name: entry.body.method })));
  }, async ({ url, requests }) => {
    const { proxy, messages } = makeProxy({ url });
    await Promise.all([
      proxy.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      proxy.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/call" }),
    ]);
    const ids = (await messages()).map((m) => m.id).sort();
    assert.deepEqual(ids, [1, 2]);
    assert.equal(requests.length, 2);
  });
});

test("appends local tools to the upstream tools/list result", async () => {
  const localTools = [
    { name: "local_probe", description: "Probe locally", inputSchema: { type: "object" } },
    { name: "local_echo", description: "Echo locally", inputSchema: { type: "object" } },
  ];
  await withServer((_req, res, entry) => {
    assert.equal(entry.body.method, "tools/list");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, {
      tools: [{ name: "find", description: "Find context", inputSchema: { type: "object" } }],
    })));
  }, async ({ url, requests }) => {
    const { proxy, messages } = makeProxy({
      url,
      localToolProvider: {
        listTools: () => localTools,
        async callTool() { return null; },
      },
    });

    await proxy.handleMessage({ jsonrpc: "2.0", id: 20, method: "tools/list" });

    const [response] = await messages();
    assert.deepEqual(response.result.tools.map((tool) => tool.name), [
      "find",
      "local_probe",
      "local_echo",
    ]);
    assert.equal(requests.length, 1);
  });
});

test("replaces an upstream tool definition when the local tool has the same name", async () => {
  const localTool = {
    name: "local_probe",
    description: "Local probe",
    inputSchema: { type: "object", required: ["query"] },
  };
  await withServer((_req, res, entry) => {
    assert.equal(entry.body.method, "tools/list");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, {
      tools: [
        { name: "find", description: "Find context", inputSchema: { type: "object" } },
        {
          name: "local_probe",
          description: "Upstream probe",
          inputSchema: { type: "object", required: ["text"] },
        },
      ],
    })));
  }, async ({ url }) => {
    const { proxy, messages } = makeProxy({
      url,
      localToolProvider: {
        listTools: () => [localTool],
        async callTool() { return null; },
      },
    });

    await proxy.handleMessage({ jsonrpc: "2.0", id: 22, method: "tools/list" });

    const [response] = await messages();
    assert.deepEqual(response.result.tools, [
      { name: "find", description: "Find context", inputSchema: { type: "object" } },
      localTool,
    ]);
  });
});

test("handles local tools without forwarding tools/call upstream", async () => {
  const calls = [];
  const { proxy, messages } = makeProxy({
    url: "http://127.0.0.1:1/mcp",
    localToolProvider: {
      listTools: () => [{ name: "local_probe" }],
      async callTool(params, context) {
        calls.push({ params, context });
        return { content: [{ type: "text", text: '{"results":[]}' }] };
      },
    },
  });

  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: { name: "local_probe", arguments: { query: "test" } },
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, {
    name: "local_probe",
    arguments: { query: "test" },
  });
  assert.equal(calls[0].context.config.user, "zeus");
  assert.deepEqual(await messages(), [
    jsonRpc(21, { content: [{ type: "text", text: '{"results":[]}' }] }),
  ]);
});

test("a proxy with no local tool provider passes both tool methods through", async () => {
  // Most harnesses run the proxy without one, so the local-tool branches must
  // stay invisible: the listing is the upstream's, and a call named like a
  // local tool is still the upstream's to answer.
  await withServer((_req, res, entry) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (entry.body.method === "tools/list") {
      res.end(JSON.stringify(jsonRpc(entry.body.id, {
        tools: [{ name: "find", description: "Find context", inputSchema: { type: "object" } }],
      })));
      return;
    }
    res.end(JSON.stringify(jsonRpc(entry.body.id, { content: [{ type: "text", text: "upstream" }] })));
  }, async ({ url, requests }) => {
    const { proxy, messages } = makeProxy({ url });

    await proxy.handleMessage({ jsonrpc: "2.0", id: 30, method: "tools/list" });
    await proxy.handleMessage({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "local_probe", arguments: { query: "test" } },
    });

    const [listed, called] = await messages();
    assert.deepEqual(listed.result.tools, [
      { name: "find", description: "Find context", inputSchema: { type: "object" } },
    ]);
    assert.deepEqual(called.result, { content: [{ type: "text", text: "upstream" }] });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.params.name, "local_probe");
  });
});

test("reloads changed credential files before calling a local tool", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openviking-mcp-proxy-"));
  const credentialPath = join(dir, "ovcli.conf");
  writeFileSync(credentialPath, "old-key", "utf-8");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let apiKey = "old-key";
  const receivedKeys = [];
  const readConfig = () => ({
    mcpUrl: "http://127.0.0.1:1/mcp",
    apiKey,
    account: "default",
    user: "zeus",
    peerId: "peer-a",
    timeoutMs: 5000,
    debug: false,
    debugLogPath: "",
    credentialSource: "ovcli",
    credentialPath,
    watchedPaths: [credentialPath],
  });
  const { proxy, messages } = makeProxy({
    readConfig,
    localToolProvider: {
      listTools: () => [{ name: "local_probe" }],
      async callTool(_params, context) {
        receivedKeys.push(context.config.apiKey);
        return { content: [{ type: "text", text: '{"results":[]}' }] };
      },
    },
  });

  apiKey = "new-key";
  writeFileSync(credentialPath, "new-key-with-different-size", "utf-8");
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 22,
    method: "tools/call",
    params: { name: "local_probe", arguments: { query: "test" } },
  });

  assert.deepEqual(receivedKeys, ["new-key"]);
  assert.equal((await messages())[0].id, 22);
});

test("reinitializes after 404 and retries the original request once", async () => {
  let call = 0;
  await withServer((_req, res, entry) => {
    call += 1;
    if (call === 1) {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sid-old" });
      res.end(JSON.stringify(jsonRpc(1, {})));
      return;
    }
    if (call === 2) {
      assert.equal(entry.headers["mcp-session-id"], "sid-old");
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: entry.body.id, error: { code: -32000, message: "session missing" } }));
      return;
    }
    if (call === 3) {
      assert.equal(entry.body.method, "initialize");
      assert.match(String(entry.body.id), /^openviking-proxy-reinit-/);
      assert.equal(entry.headers["mcp-session-id"], undefined);
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sid-new" });
      res.end(JSON.stringify(jsonRpc(entry.body.id, {})));
      return;
    }
    assert.equal(entry.headers["mcp-session-id"], "sid-new");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(2, { ok: true })));
  }, async ({ url, requests }) => {
    const { proxy, messages } = makeProxy({ url });
    await proxy.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await proxy.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const responses = await messages();
    assert.equal(responses.at(-1).id, 2);
    assert.deepEqual(responses.at(-1).result, { ok: true });
    assert.equal(requests.length, 4);
  });
});

test("maps 401/403 to actionable JSON-RPC auth errors", async () => {
  await withServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "bad token" } }));
  }, async ({ url }) => {
    const { proxy, messages } = makeProxy({ url });
    await proxy.handleMessage({ jsonrpc: "2.0", id: 7, method: "tools/list" });
    const [msg] = await messages();
    assert.equal(msg.id, 7);
    assert.equal(msg.error.code, -32001);
    assert.match(msg.error.message, /authentication failed/i);
    assert.equal(msg.error.data.status, 401);
    assert.equal(msg.error.data.serverMessage, "bad token");
  });
});

test("DELETEs the upstream MCP session on close", async () => {
  await withServer((_req, res, entry) => {
    if (entry.method === "POST") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sid-close" });
      res.end(JSON.stringify(jsonRpc(1, {})));
      return;
    }
    assert.equal(entry.method, "DELETE");
    assert.equal(entry.headers["mcp-session-id"], "sid-close");
    res.writeHead(204);
    res.end("");
  }, async ({ url, requests }) => {
    const { proxy } = makeProxy({ url });
    await proxy.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    await proxy.closeSession();
    assert.equal(requests.at(-1).method, "DELETE");
  });
});

test("an aborted request maps to -32004 naming the timeout budget", async () => {
  const { proxy, messages } = makeProxy({
    url: "http://127.0.0.1:1933/mcp",
    configOverrides: { timeoutMs: 40 },
    // Stalls until aborted, like a real signal-aware fetch against a slow server.
    fetchImpl: (_url, { signal } = {}) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const err = new Error("This operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  await proxy.handleMessage({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} });
  const [res] = await messages();
  assert.equal(res.id, 7);
  assert.equal(res.error.code, -32004);
  assert.match(res.error.message, /timed out after 40ms/);
  assert.match(res.error.message, /OPENVIKING_TIMEOUT_MS/);
  assert.equal(res.error.data.timeoutMs, 40);
  assert.equal(res.error.data.mcpUrl, "http://127.0.0.1:1933/mcp");
});

test("a genuine connection failure still maps to -32001", async () => {
  const { proxy, messages } = makeProxy({
    url: "http://127.0.0.1:1933/mcp",
    fetchImpl: () => {
      throw new TypeError("fetch failed");
    },
  });
  await proxy.handleMessage({ jsonrpc: "2.0", id: 8, method: "initialize", params: {} });
  const [res] = await messages();
  assert.equal(res.id, 8);
  assert.equal(res.error.code, -32001);
  assert.match(res.error.message, /reachable/);
});

test("forwards the caller's W3C trace context as a traceparent header", async () => {
  const traceparent = "00-11111111111111111111111111111111-2222222222222222-01";
  await withServer((_req, res, entry) => {
    // SEP-414 clients put the W3C trace context in params._meta.traceparent.
    // The server extracts trace context from HTTP headers only, so a proxy
    // that forwards the body without the header starts a new trace. See #8062.
    assert.equal(entry.headers.traceparent, traceparent);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, {})));
  }, async ({ url }) => {
    const { proxy } = makeProxy({ url });
    await proxy.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "recall",
        arguments: {},
        _meta: { traceparent },
      },
    });
  });
});

test("does not invent a traceparent header when the caller sends none", async () => {
  await withServer((_req, res, entry) => {
    assert.equal(entry.headers.traceparent, undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, {})));
  }, async ({ url }) => {
    const { proxy } = makeProxy({ url });
    await proxy.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "recall", arguments: {} },
    });
  });
});

test("does not forward a traceparent from methods outside the tools/call scope", async () => {
  const traceparent = "00-11111111111111111111111111111111-2222222222222222-01";
  await withServer((_req, res, entry) => {
    // #8062 scopes this to tools/call. A tools/list call the caller traced
    // must keep its behaviour, so the header stays absent.
    assert.equal(entry.headers.traceparent, undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, {})));
  }, async ({ url }) => {
    const { proxy } = makeProxy({ url });
    await proxy.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
      params: { _meta: { traceparent } },
    });
  });
});

test("rejects traceparent values that are not valid W3C trace context", async () => {
  const invalid = [
    "00-00000000000000000000000000000000-2222222222222222-01", // all-zero trace-id
    "00-11111111111111111111111111111111-0000000000000000-01", // all-zero parent-id
    "00-nothex-2222222222222222-01",                          // malformed
    "01-11111111111111111111111111111111-2222222222222222-01", // unsupported version
    "00-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-2222222222222222-01", // uppercase trace-id
    "00-11111111111111111111111111111111-BBBBBBBBBBBBBBBB-01", // uppercase parent-id
    "00-11111111111111111111111111111111-2222222222222222-0A", // uppercase flags
  ];
  for (const value of invalid) {
    await withServer((_req, res, entry) => {
      assert.equal(entry.headers.traceparent, undefined, `forwarded ${value}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(jsonRpc(entry.body.id, {})));
    }, async ({ url }) => {
      const { proxy } = makeProxy({ url });
      await proxy.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "recall", arguments: {}, _meta: { traceparent: value } },
      });
    });
  }
});

async function forwardedHistoryCalls(calls, defaultHistorySession) {
  return withServer((_req, res, entry) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(jsonRpc(entry.body.id, { content: [] })));
  }, async ({ url, requests }) => {
    const { proxy } = makeProxy({ url, defaultHistorySession });
    for (const [index, params] of calls.entries()) {
      await proxy.handleMessage({ jsonrpc: "2.0", id: 100 + index, method: "tools/call", params });
    }
    return requests.map((request) => request.body.params);
  });
}

test("session_history without a session gets the harness's current session", async () => {
  const seen = [];
  const forwarded = await forwardedHistoryCalls([
    { name: "session_history", arguments: { action: "search", query: "ECONNRESET" } },
    { name: "session_history", arguments: { action: "overview", session: "  " } },
    { name: "session_history", _meta: { sessionId: "thread-1" } },
  ], (params) => {
    seen.push(params);
    return "cc-current";
  });

  assert.deepEqual(forwarded, [
    { name: "session_history", arguments: { action: "search", query: "ECONNRESET", session: "cc-current" } },
    { name: "session_history", arguments: { action: "overview", session: "cc-current" } },
    { name: "session_history", _meta: { sessionId: "thread-1" }, arguments: { session: "cc-current" } },
  ]);
  // The harness reads the call itself, e.g. Codex's `_meta.sessionId`.
  assert.deepEqual(seen[2]._meta, { sessionId: "thread-1" });
});

test("a session the model passed and other tools are forwarded unchanged", async () => {
  const calls = [
    { name: "session_history", arguments: { action: "read", id: "3fa91c#870", session: "cc-other,cc-older" } },
    { name: "read", arguments: { uri: "viking://resources/a.md" } },
    { name: "openviking_session_history", arguments: { action: "overview" } },
  ];
  const forwarded = await forwardedHistoryCalls(calls, () => "cc-current");
  assert.deepEqual(forwarded, calls);
});

test("session stays empty when the harness cannot tell the current session", async () => {
  const call = { name: "session_history", arguments: { action: "overview" } };
  assert.deepEqual(await forwardedHistoryCalls([call], () => ""), [call]);
  assert.deepEqual(await forwardedHistoryCalls([call], () => { throw new Error("no binding"); }), [call]);
  assert.deepEqual(await forwardedHistoryCalls([call], undefined), [call]);
});
