/** Exercise the extension lifecycle with REST available and MCP refused. */

// First: the modules below read the home as they load.
import "../../memory-plugin-shared/testing/temp-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXTENSION_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const EXTENSION_URL = pathToFileURL(EXTENSION_DIR + "/").href;

// Only the extension's own relative `.js` specifiers are touched, and only
// after the real resolution has already failed, so nothing else in the process
// can change meaning because this file ran.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const inExtension = typeof context?.parentURL === "string"
      && context.parentURL.startsWith(EXTENSION_URL);
    if (!inExtension || !specifier.startsWith(".") || !specifier.endsWith(".js")) {
      return nextResolve(specifier, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch {
      return nextResolve(specifier.slice(0, -3) + ".ts", context);
    }
  },
});

const MANAGED_ENV = [
  "OPENVIKING_CREDENTIAL_SOURCE",
  "OPENVIKING_CLI_CONFIG_FILE",
  "OPENVIKING_CONFIG_FILE",
  "OPENVIKING_URL",
  "OPENVIKING_BASE_URL",
  "OPENVIKING_MCP_URL",
  "OPENVIKING_API_KEY",
  "OPENVIKING_BEARER_TOKEN",
  "OPENVIKING_ACCOUNT",
  "OPENVIKING_USER",
  "OPENVIKING_AUTH_MODE",
  "OPENVIKING_PEER_ID",
  "OPENVIKING_DEBUG",
  "OPENVIKING_DEBUG_LOG",
  "OV_DEBUG_LOG",
  "OPENVIKING_PENDING_DIR",
  "OPENVIKING_HOOK_STATE_DIR",
  "OPENVIKING_RECALL_TRACK_USAGE",
];

async function startServer() {
  const initializes = [];
  const requests = [];
  const tags = [];
  const gate = { rest: null, result: {}, mcp: null };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const path = (req.url || "").split("?")[0];
      requests.push(`${req.method} ${path}`);
      if (path === "/mcp") {
        let method = null;
        let message;
        try {
          message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          method = message?.method ?? null;
        } catch {
          // A malformed body is still a post worth ignoring, not a crash.
        }
        if (method === "initialize") initializes.push(Date.now());
        if (gate.mcp && message) {
          if (message.id === undefined) { res.writeHead(202).end(); return; }
          const result = method === "initialize"
            ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
            : method === "tools/list"
              ? { tools: [{ name: "read", inputSchema: { type: "object" } }] }
              : gate.mcp;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
          return;
        }
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "root key cannot reach /mcp" }));
        return;
      }
      await gate.rest;
      if (path.endsWith("/batch_set_tags")) tags.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      // Everything the REST half touches: the profile fetch, recall, capture.
      // An empty result keeps each of them a no-op.
      res.writeHead(200, { "content-type": "application/json" });
      const result = typeof gate.result === "function" ? gate.result(req) : gate.result;
      res.end(JSON.stringify({ status: "ok", result }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    initializes,
    requests,
    tags,
    gate,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The slice of pi's API `index.ts` reaches for. */
function fakePi() {
  const handlers = new Map();
  const tools = [];
  const definitions = new Map();
  return {
    pi: {
      on(event, handler) { handlers.set(event, handler); },
      registerTool(tool) { tools.push(tool?.name); definitions.set(tool.name, tool); },
      registerCommand() {},
      appendEntry() {},
      getAllTools() { return []; },
      sendMessage() {},
    },
    handlers,
    tools,
    definitions,
  };
}

function fakeCtx(notified = [], statuses = []) {
  return {
    sessionManager: {
      getSessionId: () => "pi-session-handshake",
      getBranch: () => [],
      getLeafId: () => "entry-1",
    },
    ui: {
      notify: (...args) => notified.push(args),
      setStatus: (...args) => statuses.push(args),
    },
    getContextUsage: () => ({ tokens: 0, contextWindow: 262144, percent: 0 }),
  };
}

/** Boot one extension instance against a throwaway config and a fake server. */
async function withExtension(t, fn, plugin = {}) {
  const server = await startServer();
  const dir = await mkdtemp(join(tmpdir(), "ov-pi-handshake-"));
  const saved = Object.fromEntries(MANAGED_ENV.map((name) => [name, process.env[name]]));
  for (const name of MANAGED_ENV) delete process.env[name];
  process.env.OPENVIKING_CREDENTIAL_SOURCE = "env";
  process.env.OPENVIKING_URL = server.url;
  process.env.OPENVIKING_API_KEY = "pi-handshake-key";
  process.env.OPENVIKING_CLI_CONFIG_FILE = join(dir, "ovcli.conf");
  process.env.OPENVIKING_CONFIG_FILE = join(dir, "ov.conf");
  process.env.OPENVIKING_PENDING_DIR = join(dir, "pending");
  process.env.OPENVIKING_HOOK_STATE_DIR = join(dir, "state");
  await writeFile(join(dir, "ovcli.conf"), JSON.stringify({ plugin: { pi: plugin } }), "utf8");

  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Dynamic, so the resolve hook above is already installed. The module is
  // evaluated once per process; each call to its default export builds a fresh
  // extension instance with its own bridge and its own session state.
  const mod = await import(pathToFileURL(join(EXTENSION_DIR, "index.ts")).href);
  assert.equal(typeof mod.default, "function");

  const { pi, handlers, tools, definitions } = fakePi();
  await mod.default(pi);
  const notified = [];
  const statuses = [];
  return fn({
    server,
    handlers,
    tools,
    definitions,
    notified,
    statuses,
    ctx: fakeCtx(notified, statuses),
    configPath: join(dir, "ovcli.conf"),
    turn: (prompt) => handlers.get("before_agent_start")(
      { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "BASE" },
      fakeCtx(notified, statuses),
    ),
    shutdown: () => handlers.get("session_shutdown")(
      { type: "session_shutdown", reason: "reload" },
      fakeCtx(notified, statuses),
    ),
  });
}

test("the first turn attempts the handshake once, and the retry waits for the next one", async (t) => {
  await withExtension(t, async ({ server, turn, shutdown, notified }) => {
    await turn("hello");
    assert.equal(
      server.initializes.length,
      1,
      "turn one must not re-attempt the handshake start() already joined",
    );

    await turn("again");
    assert.equal(
      server.initializes.length,
      2,
      "turn two is the retry branch doing its job on a toolless session",
    );

    await turn("and again");
    assert.equal(server.initializes.length, 3, "and it keeps retrying while there are no tools");

    // The failure is announced once, not once per attempt.
    const warnings = notified.filter(([message]) => /no tools this session/.test(message));
    assert.equal(warnings.length, 1, JSON.stringify(notified));
    assert.match(warnings[0][0], /403/);

    await shutdown();
  });
});

test("a refused handshake still leaves the session working", async (t) => {
  await withExtension(t, async ({ turn, tools, statuses, shutdown }) => {
    const result = await turn("hello");
    // No tools registered, but the session is live: the system prompt still
    // comes back (or at worst undefined), and the status line flags the gap.
    assert.deepEqual(tools, []);
    if (result) assert.ok(!/OpenViking tools/.test(result.systemPrompt));
    assert.ok(
      statuses.some(([, status]) => /tools ✗/.test(status)),
      JSON.stringify(statuses),
    );
    await shutdown();
  });
});

test("custom runs neither recall an absent query nor reuse the previous run's block", async (t) => {
  await withExtension(t, async ({ server, handlers, ctx, turn, shutdown }) => {
    await turn("remember the deployment settings");
    server.gate.result = { rendered: "<openviking-context>previous recall</openviking-context>" };
    const context = () => handlers.get("context")({
      messages: [{ role: "user", content: "remember the deployment settings" }],
    }, ctx);
    const first = await context();
    assert.match(JSON.stringify(first.messages), /previous recall/);
    const recallRequests = () => server.requests.filter((request) => request === "POST /api/v1/search/search").length;
    const requests = recallRequests();
    assert.ok(requests > 0);

    const customRun = () => handlers.get("before_agent_start")({
      type: "before_agent_start", messageType: "custom", systemPrompt: "BASE",
      message: { customType: "notification", content: "done", display: false },
    }, ctx);
    await customRun();
    assert.doesNotMatch(JSON.stringify((await context()).messages), /previous recall/);
    assert.equal(recallRequests(), requests);

    // Leave one user prompt pending, then replace its run with an idle custom
    // event before context. No absent/stale query may reach the shared flow.
    await turn("a pending query");
    await customRun();
    const custom = await context();
    assert.doesNotMatch(JSON.stringify(custom.messages), /previous recall/);
    assert.equal(recallRequests(), requests);

    await turn("recall for the next user turn");
    assert.match(JSON.stringify((await context()).messages), /previous recall/);
    assert.equal(recallRequests(), requests + 1);
    await shutdown();
  });
});

test("reload clears only the owning extension's coexistence marker", async (t) => {
  await withExtension(t, async ({ turn, shutdown }) => {
    await turn("hello");
    assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__);
    await shutdown();
    assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined);
  });
  await withExtension(t, async ({ turn, shutdown }) => {
    await turn("hello");
    const replacement = { dir: "another-instance" };
    globalThis.__OPENVIKING_PI_EXTENSION__ = replacement;
    await shutdown();
    assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, replacement);
    delete globalThis.__OPENVIKING_PI_EXTENSION__;
  });
});

test("shutdown during the session opening cannot restore the marker or register tools", async (t) => {
  await withExtension(t, async ({ server, turn, shutdown, tools }) => {
    let release;
    server.gate.rest = new Promise((resolve) => { release = resolve; });
    const starting = turn("hello");
    await shutdown();
    release();
    await starting;
    assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined);
    assert.deepEqual(tools, []);
    assert.equal(server.initializes.length, 0);
  });
});

for (const plugin of [{ mcpEnabled: false }, { bypassSession: true }]) {
  test("MCP stays off for " + JSON.stringify(plugin), async (t) => {
    await withExtension(t, async ({ server, turn, shutdown, configPath }) => {
      // The instance loads configuration at construction, so reload it first.
      await shutdown();
      await writeFile(configPath, JSON.stringify({ plugin: { pi: plugin } }));
      const { default: extension } = await import(pathToFileURL(join(EXTENSION_DIR, "index.ts")).href);
      const { pi, handlers } = fakePi();
      await extension(pi);
      await handlers.get("before_agent_start")({ prompt: "hello", systemPrompt: "BASE" }, fakeCtx());
      assert.equal(server.initializes.length, 0);
      await handlers.get("session_shutdown")({}, fakeCtx());
    });
  });
}

for (const plugin of [{ autoCapture: false }, { autoCapture: false, takeoverEnabled: true }]) {
  test("compaction and shutdown do not write with " + JSON.stringify(plugin), async (t) => {
    await withExtension(t, async ({ server, shutdown, configPath }) => {
      await shutdown();
      await writeFile(configPath, JSON.stringify({ plugin: { pi: { ...plugin, mcpEnabled: false } } }));
      const { default: extension } = await import(pathToFileURL(join(EXTENSION_DIR, "index.ts")).href);
      const { pi, handlers } = fakePi();
      await extension(pi);
      await handlers.get("before_agent_start")({ prompt: "hello", systemPrompt: "BASE" }, fakeCtx());
      server.requests.length = 0;
      const compaction = await handlers.get("session_before_compact")(
        { type: "session_before_compact", preparation: { firstKeptEntryId: "entry-1", tokensBefore: 1 } },
        fakeCtx(),
      );
      assert.equal(compaction, undefined, "pi keeps its own compaction");
      await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, fakeCtx());
      assert.deepEqual(server.requests.filter((r) => r.startsWith("POST")), []);
    });
  });
}

test("recall and MCP delivery count a URI once per user entry, including repeated prompts", async (t) => {
  await withExtension(t, async ({ server, handlers, ctx, definitions, shutdown }) => {
    const uri = "viking://resources/deployment.md";
    const text = "deployment settings";
    server.gate.mcp = { content: [{ type: "text", text }] };
    server.gate.result = (req) => req.url.startsWith("/api/v1/search/search")
      ? { rendered: `<memory uri="${uri}" detail="full">${text}</memory>`, entries: [{ uri, text, detail: "full" }] }
      : {};
    const branch = [];
    ctx.sessionManager.getBranch = () => branch;
    ctx.sessionManager.buildContextEntries = () => branch;
    for (const id of ["user-1", "user-2"]) {
      await handlers.get("before_agent_start")({ prompt: "remember deployment settings", systemPrompt: "BASE", messageType: "user" }, ctx);
      branch.push({ id, type: "message", message: { role: "user", content: "remember deployment settings" } });
      const context = () => handlers.get("context")({ messages: branch.map((entry) => ({ ...entry.message })) }, ctx);
      assert.match(JSON.stringify((await context()).messages), /deployment settings/);
      const result = await definitions.get("openviking_read").execute(id + "-read", { uris: [uri] }, undefined, undefined, ctx);
      await handlers.get("tool_result")({ toolCallId: id + "-read", toolName: "openviking_read", ...result }, ctx);
      await context();
      assert.equal(server.tags.length, branch.length, "recall, read and provider retries share the user entry ID");
    }
    assert.deepEqual(server.tags.map((body) => body.uris), [[uri], [uri]]);
    await shutdown();
  }, { recallTrackUsage: true, autoCapture: false, skillCatalog: false });
});

test("compaction retains provenance for the refreshed profile and archive on the next run", async (t) => {
  await withExtension(t, async ({ server, handlers, ctx, shutdown }) => {
    const profileUri = "viking://user/default/memories/profile.md";
    const archiveUri = "viking://user/default/sessions/pi-pi-session-handshake/history/archive_1";
    let profile = "alpha profile";
    server.gate.result = (req) => {
      const url = new URL(req.url, server.url);
      if (url.pathname.endsWith("/content/read")) return url.searchParams.get("uri") === profileUri ? profile : "";
      if (url.pathname.endsWith("/system/status")) return { user: "default" };
      if (url.pathname.endsWith("/fs/ls")) return [];
      if (url.pathname.endsWith("/context")) return { latest_archive_overview: "new archive overview", latest_archive_uri: archiveUri };
      return {};
    };
    const branch = [];
    ctx.sessionManager.getBranch = () => branch;
    ctx.sessionManager.buildContextEntries = () => branch;
    const turn = async (id) => {
      const opening = await handlers.get("before_agent_start")({ prompt: id, systemPrompt: "BASE", messageType: "user" }, ctx);
      branch.push({ id, type: "message", message: { role: "user", content: id } });
      await handlers.get("context")({ messages: branch.map((entry) => ({ ...entry.message })) }, ctx);
      return opening;
    };
    assert.match((await turn("user-1")).systemPrompt, /alpha profile/);
    assert.deepEqual(server.tags.flatMap((body) => body.uris), [profileUri]);
    profile = "beta profile";
    await handlers.get("session_compact")({}, ctx);
    const second = await turn("user-2");
    assert.match(second.systemPrompt, /beta profile/);
    assert.match(second.systemPrompt, /new archive overview/);
    assert.deepEqual(server.tags.flatMap((body) => body.uris), [profileUri, archiveUri + "/.overview.md", profileUri]);
    await handlers.get("context")({ messages: branch.map((entry) => ({ ...entry.message })) }, ctx);
    assert.equal(server.tags.length, 2, "provider retries do not recount the opening");
    await shutdown();
  }, { recallTrackUsage: true, mcpEnabled: false, autoCapture: false, resumeArchiveInject: true, skillCatalog: false });
});
