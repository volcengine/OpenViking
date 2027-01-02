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
import { enqueue, listPending } from "../../agent-hook-plugin/lib/pending-queue.mjs";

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
];

async function startServer() {
  const initializes = [];
  const requests = [];
  const gate = { rest: null, replay: null, releaseReplay: null, messagesStatus: 200, result: {} };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const path = (req.url || "").split("?")[0];
      requests.push(`${req.method} ${path}`);
      if (path === "/mcp") {
        let method = null;
        try {
          method = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.method ?? null;
        } catch {
          // A malformed body is still a post worth ignoring, not a crash.
        }
        if (method === "initialize") initializes.push(Date.now());
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ detail: "root key cannot reach /mcp" }));
        return;
      }
      if (/\/messages(?:\/batch)?$/.test(path)) {
        await gate.replay;
        if (gate.messagesStatus !== 200) {
          res.writeHead(gate.messagesStatus, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "error", error: { message: "message rejected" } }));
          return;
        }
      } else {
        await gate.rest;
      }
      // Everything the REST half touches: the profile fetch, recall, capture.
      // An empty result keeps each of them a no-op.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", result: gate.result }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    initializes,
    requests,
    gate,
    close: () => { gate.releaseReplay?.(); return new Promise((resolve) => server.close(resolve)); },
  };
}

/** The slice of pi's API `index.ts` reaches for. */
function fakePi() {
  const handlers = new Map();
  const tools = [];
  const commands = new Map();
  const entries = [];
  return {
    pi: {
      on(event, handler) { handlers.set(event, handler); },
      registerTool(tool) { tools.push(tool?.name); },
      registerCommand(name, command) { commands.set(name, command); },
      appendEntry(customType, data) { entries.push({ id: `custom-${entries.length}`, type: "custom", customType, data }); },
      getAllTools() { return []; },
      sendMessage() {},
    },
    handlers,
    tools,
    commands,
    entries,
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

  const { pi, handlers, tools, commands, entries } = fakePi();
  await mod.default(pi);
  const notified = [];
  const statuses = [];
  const branch = [];
  const makeCtx = () => {
    const ctx = fakeCtx(notified, statuses);
    ctx.sessionManager.getBranch = () => [...branch, ...entries];
    return ctx;
  };
  return fn({
    server,
    handlers,
    tools,
    notified,
    statuses,
    ctx: makeCtx(),
    makeCtx,
    branch,
    commands,
    entries,
    configPath: join(dir, "ovcli.conf"),
    turn: (prompt) => handlers.get("before_agent_start")(
      { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "BASE" },
      makeCtx(),
    ),
    shutdown: () => handlers.get("session_shutdown")(
      { type: "session_shutdown", reason: "reload" },
      makeCtx(),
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


async function waitFor(predicate, message = "condition did not settle") {
  const deadline = Date.now() + 3000;
  while (!await predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function holdReplay(server) {
  server.gate.replay = new Promise((resolve) => { server.gate.releaseReplay = resolve; });
  return () => server.gate.releaseReplay();
}

function userEntry(id, content) {
  return { id, type: "message", message: { role: "user", content, timestamp: Date.now() } };
}

test("an abort-on-settle host can recall on the first turn", async (t) => {
  await withExtension(t, async ({ handlers, server, makeCtx, shutdown }) => {
    const controller = new AbortController();
    const startupCtx = makeCtx();
    startupCtx.signal = controller.signal;
    startupCtx.ui = new Proxy(startupCtx.ui, {
      get(target, key) {
        assert.equal(controller.signal.aborted, false, "retired startup context was reused");
        return target[key];
      },
    });
    await handlers.get("session_start")({ reason: "new" }, startupCtx);
    controller.abort();
    assert.deepEqual(server.requests, []);
    await handlers.get("before_agent_start")({ prompt: "desktop startup recall probe", systemPrompt: "BASE" }, makeCtx());
    await handlers.get("context")({ messages: [{ role: "user", content: "desktop startup recall probe" }] }, makeCtx());
    assert.ok(server.requests.some((request) => /search/.test(request)));
    await shutdown();
  });
});

test("native pi still prefetches its startup", async (t) => {
  await withExtension(t, async ({ handlers, server, ctx, turn, shutdown }) => {
    await handlers.get("session_start")({ reason: "new" }, ctx);
    await waitFor(() => server.requests.length > 0);
    await turn("first native turn");
    assert.equal(server.initializes.length, 1);
    await shutdown();
  });
});

test("first-turn recall and durable capture do not wait for startup replay", async (t) => {
  await withExtension(t, async ({ server, turn, handlers, makeCtx, branch, entries, commands, shutdown }) => {
    const sid = "pi-pi-session-handshake";
    await enqueue("addMessage", sid, { role: "user", content: "queued before startup" }, { createdAt: Date.now() + 10000 });
    const release = holdReplay(server);
    try {
      await turn("first query while old writes are pending");
      await waitFor(() => server.requests.some((request) => /messages/.test(request)));
      await handlers.get("context")({ messages: [{ role: "user", content: "first query while old writes are pending" }] }, makeCtx());
      assert.ok(server.requests.some((request) => /search/.test(request)));
      branch.push(userEntry("user-1", "identical captured text with enough detail"));
      branch.push(userEntry("user-2", "identical captured text with enough detail"));
      await handlers.get("turn_end")({ message: { role: "assistant" } }, makeCtx());
      const queued = (await listPending()).filter(({ entry }) => entry.sessionId === sid);
      assert.deepEqual(queued.map(({ entry }) => entry.payload.turn_id), ["user-1", "user-2"]);
      assert.ok(queued.every(({ entry }) => entry.createdAt > Date.now()));
      assert.notEqual(queued[0].entry.dedupKey, queued[1].entry.dedupKey);
      await commands.get("viking").handler("commit", makeCtx());
      assert.equal(server.requests.filter((request) => request.endsWith("/commit")).length, 0);

      await Promise.race([
        shutdown(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("shutdown waited on background replay")), 1000)),
      ]);
      assert.ok(entries.some((entry) => entry.data?.captureGap === true));
      assert.equal(server.requests.filter((request) => request.endsWith("/commit")).length, 0);
    } finally {
      release();
      await waitFor(async () => (await listPending()).length === 0);
    }
  }, { takeoverEnabled: true });
});

test("an empty desktop branch is reported and a later branch restores capture", async (t) => {
  await withExtension(t, async ({ turn, handlers, makeCtx, branch, statuses, commands, notified, shutdown }) => {
    await turn("desktop branch probe");
    await handlers.get("turn_end")({ message: { role: "assistant" } }, makeCtx());
    assert.match(statuses.at(-1)[1], /capture ✗/);
    await commands.get("viking").handler("", makeCtx());
    assert.match(notified.at(-1)[0], /capture: unavailable/);
    branch.push(userEntry("working-user", "capturable branch is now available"));
    await handlers.get("turn_end")({ message: { role: "assistant" } }, makeCtx());
    assert.doesNotMatch(statuses.at(-1)[1], /capture ✗/);
    await shutdown();
  });
});

for (const takeoverEnabled of [false, true]) {
  test("permanent replay loss survives restart and blocks commits with takeover=" + takeoverEnabled, async (t) => {
    await withExtension(t, async ({ server, turn, handlers, makeCtx, entries, commands, shutdown, notified }) => {
      await enqueue("addMessage", "pi-pi-session-handshake", { role: "user", content: "permanently refused old message" });
      server.gate.messagesStatus = 400;
      await turn("query after a permanent replay failure");
      await waitFor(async () => {
        await commands.get("viking").handler("", makeCtx());
        return entries.some((entry) => entry.data?.captureGap === true);
      });
      await commands.get("viking").handler("commit", makeCtx());
      assert.match(notified.at(-1)[0], /cannot commit/);
      await shutdown();
      assert.equal(server.requests.filter((request) => request.endsWith("/commit")).length, 0);

      server.gate.messagesStatus = 200;
      const { default: extension } = await import(pathToFileURL(join(EXTENSION_DIR, "index.ts")).href);
      const next = fakePi();
      await extension(next.pi);
      await next.handlers.get("before_agent_start")({ prompt: "resumed after capture loss", systemPrompt: "BASE" }, makeCtx());
      await next.commands.get("viking").handler("commit", makeCtx());
      assert.match(notified.at(-1)[0], /cannot commit/);
      await next.handlers.get("session_shutdown")({}, makeCtx());
      assert.equal(server.requests.filter((request) => request.endsWith("/commit")).length, 0);
    }, { takeoverEnabled });
  });
}
