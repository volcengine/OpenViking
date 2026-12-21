/** Exercise multi-session isolation: ctx.cwd config/peer/bypass resolution and ref-counted coexistence marker. */

// First: the modules below read the home as they load.
import "../../memory-plugin-shared/testing/temp-home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXTENSION_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const EXTENSION_URL = pathToFileURL(EXTENSION_DIR + "/").href;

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
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const path = (req.url || "").split("?")[0];
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = null;
      }
      seen.push({
        method: req.method,
        path,
        peer: req.headers["x-openviking-actor-peer"] || "",
        body,
      });
      res.setHeader("content-type", "application/json");
      if (path === "/health") {
        res.end(JSON.stringify({ status: "ok", healthy: true, version: "0.5.9" }));
        return;
      }
      if (path === "/mcp") {
        if (!body || body.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = body.method === "initialize"
          ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
          : body.method === "tools/list"
            ? { tools: [{ name: "find", inputSchema: { type: "object" } }] }
            : { content: [] };
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
        return;
      }
      if (path === "/api/v1/privacy-configs/seal") {
        const texts = (body?.texts || []).map(() => null);
        res.end(JSON.stringify({ status: "ok", result: { revision: "r1", texts } }));
        return;
      }
      res.end(JSON.stringify({ status: "ok", result: {} }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function fakePi() {
  const handlers = new Map();
  const tools = [];
  return {
    pi: {
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerTool(tool) { tools.push(tool?.name); },
      registerCommand() {},
      appendEntry() {},
      getAllTools() { return []; },
      sendMessage() {},
    },
    async emit(event, payload, ctx) {
      let result;
      for (const handler of handlers.get(event) ?? []) {
        const out = await handler(payload, ctx);
        if (out !== undefined) result = out;
      }
      return result;
    },
    tools,
  };
}

function fakeCtx(cwd, sessionId = "pi-session-multi") {
  const notified = [];
  const statuses = [];
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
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

async function setupEnv(t, pluginConfig = {}) {
  const server = await startServer();
  const root = await mkdtemp(join(tmpdir(), "ov-pi-multi-"));
  const prevCwd = process.cwd();
  const saved = Object.fromEntries(MANAGED_ENV.map((name) => [name, process.env[name]]));
  for (const name of MANAGED_ENV) delete process.env[name];

  const processDir = join(root, "process-ws");
  const projectDir = join(root, "project-alpha");
  const bypassedDir = join(root, "bypassed-ws", "app");
  await mkdir(join(processDir, ".openviking"), { recursive: true });
  await mkdir(join(projectDir, ".openviking"), { recursive: true });
  await mkdir(join(bypassedDir, ".openviking"), { recursive: true });
  await writeFile(join(processDir, ".openviking", "config.json"), JSON.stringify({ version: 1, peer: { id: "process-cwd-peer" } }));
  await writeFile(join(projectDir, ".openviking", "config.json"), JSON.stringify({ version: 1, peer: { id: "project-alpha-peer" } }));
  await writeFile(join(bypassedDir, ".openviking", "config.json"), JSON.stringify({ version: 1, peer: { id: "bypassed-peer" } }));

  const cliConfigPath = join(root, "ovcli.conf");
  await writeFile(cliConfigPath, JSON.stringify({ plugin: { pi: pluginConfig } }), "utf8");

  process.env.OPENVIKING_CREDENTIAL_SOURCE = "env";
  process.env.OPENVIKING_URL = server.url;
  process.env.OPENVIKING_API_KEY = "pi-multi-key";
  process.env.OPENVIKING_CLI_CONFIG_FILE = cliConfigPath;
  process.env.OPENVIKING_CONFIG_FILE = join(root, "ov.conf");
  process.env.OPENVIKING_PENDING_DIR = join(root, "pending");
  process.env.OPENVIKING_HOOK_STATE_DIR = join(root, "state");
  process.chdir(processDir);

  t.after(async () => {
    process.chdir(prevCwd);
    delete globalThis.__OPENVIKING_PI_EXTENSION__;
    delete globalThis[Symbol.for("openviking.pi.extension.markers")];
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const mod = await import(pathToFileURL(join(EXTENSION_DIR, "index.ts")).href);
  return { server, root, processDir, projectDir, bypassedDir, extension: mod.default };
}

test("resolves workspace config and actor peer from ctx.cwd instead of process.cwd()", async (t) => {
  const { server, projectDir, extension } = await setupEnv(t);
  const pi = fakePi();
  await extension(pi.pi);

  const ctx = fakeCtx(projectDir, "sess-alpha");
  await pi.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "hello", systemPrompt: "BASE" }, ctx);

  const mcpCalls = server.seen.filter((r) => r.path === "/mcp");
  const restCalls = server.seen.filter((r) => r.path !== "/mcp");
  assert.ok(mcpCalls.length > 0, "expected MCP handshake requests");
  assert.ok(restCalls.length > 0, "expected REST session requests");
  assert.ok(mcpCalls.every((r) => r.peer === "project-alpha-peer"), `MCP peers: ${JSON.stringify(mcpCalls.map((r) => r.peer))}`);
  assert.ok(restCalls.every((r) => r.peer === "project-alpha-peer"), `REST peers: ${JSON.stringify(restCalls.map((r) => r.peer))}`);

  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
});

test("checks bypassSessionPatterns against ctx.cwd and sessionId", async (t) => {
  const { server, projectDir, bypassedDir, extension } = await setupEnv(t, {
    bypassSessionPatterns: ["**/bypassed-ws/**", "secret-sess-*"],
  });

  // Bypassed via ctx.cwd even though process.cwd() is not bypassed.
  const piA = fakePi();
  await extension(piA.pi);
  const ctxA = fakeCtx(bypassedDir, "normal-sess");
  await piA.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "hello", systemPrompt: "BASE" }, ctxA);
  assert.equal(server.seen.length, 0, `expected no requests for bypassed ctx.cwd, got ${JSON.stringify(server.seen)}`);
  assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined);
  await piA.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxA);

  // Bypassed via sessionId even when ctx.cwd is not bypassed.
  const piB = fakePi();
  await extension(piB.pi);
  const ctxB = fakeCtx(projectDir, "secret-sess-42");
  await piB.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "hello", systemPrompt: "BASE" }, ctxB);
  assert.equal(server.seen.length, 0, `expected no requests for bypassed sessionId, got ${JSON.stringify(server.seen)}`);
  assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined);
  await piB.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxB);
});

test("ref-counts global extension marker across concurrent sessions", async (t) => {
  const { projectDir, processDir, extension } = await setupEnv(t);

  const piA = fakePi();
  await extension(piA.pi);
  const ctxA = fakeCtx(projectDir, "sess-a");
  await piA.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "hello", systemPrompt: "BASE" }, ctxA);
  assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__, "marker set after session A starts");

  const piB = fakePi();
  await extension(piB.pi);
  const ctxB = fakeCtx(processDir, "sess-b");
  await piB.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "hello", systemPrompt: "BASE" }, ctxB);
  assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__, "marker set after session B starts");

  // Shutting down B must keep the marker alive while A is still running.
  await piB.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxB);
  assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__, "marker must remain defined while session A is active");

  // Shutting down the last active session clears the marker.
  await piA.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxA);
  assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined);
});

test("sealing honors ctx.cwd bypass in both directions", async (t) => {
  const { server, projectDir, bypassedDir, extension } = await setupEnv(t, {
    sealSecrets: true,
    bypassSessionPatterns: ["**/bypassed-ws/**"],
  });

  // 1. process.cwd() is NOT bypassed, but ctx.cwd IS bypassed -> seal must not call server.
  const piBypassed = fakePi();
  await extension(piBypassed.pi);
  const ctxBypassed = fakeCtx(bypassedDir, "sess-seal-bypassed");
  await piBypassed.emit("input", { text: "hello world", source: "interactive" }, ctxBypassed);
  assert.equal(server.seen.length, 0, `expected no seal calls for bypassed ctx.cwd, got ${JSON.stringify(server.seen)}`);
  await piBypassed.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxBypassed);

  // 2. process.cwd() IS bypassed, but ctx.cwd is NOT bypassed -> seal must still activate.
  process.chdir(bypassedDir);
  const piActive = fakePi();
  await extension(piActive.pi);
  const ctxActive = fakeCtx(projectDir, "sess-seal-active");
  await piActive.emit("input", { text: "hello world", source: "interactive" }, ctxActive);
  assert.ok(server.seen.some((r) => r.path === "/api/v1/privacy-configs/seal"), `expected seal call for non-bypassed ctx.cwd, got ${JSON.stringify(server.seen)}`);
  await piActive.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctxActive);
});
