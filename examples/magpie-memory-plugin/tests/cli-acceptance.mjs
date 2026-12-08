// Opt-in real Claude CLI -> Magpie gateway -> Bun plugin acceptance.
// Both OV and the Anthropic model endpoint are recording/scripted fixtures.
// No real OpenViking server or real model inference is used.
//
// MAGPIE_BIN=/path/to/magpie CLAUDE_BIN=/path/to/claude BUN_BIN=/path/to/bun \
//   node examples/magpie-memory-plugin/tests/cli-acceptance.mjs
// Optional: MAGPIE_PLUGIN_TARGET=/path/to/unpacked/plugin
// Optional native lifecycle: NATIVE_PLUGIN_DIR=/checkout/examples/agent-hook-plugin
// runs a third Claude session with --plugin-dir and verifies actual hook injection.
// Optional: MAGPIE_ACCEPTANCE_EVIDENCE=/tmp/acceptance.json saves synthetic wire evidence.
// The binary is copied into the disposable root because Magpie's portable
// mode can otherwise choose a sibling data/ directory outside the test HOME.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

for (const name of ["MAGPIE_BIN", "CLAUDE_BIN", "BUN_BIN"]) assert.ok(process.env[name], `Set ${name}`);
const root = await fs.mkdtemp(join(tmpdir(), "magpie-cli-acceptance-"));
const home = join(root, "home"), workspace = join(root, "workspace");
const target = resolve(process.env.MAGPIE_PLUGIN_TARGET || fileURLToPath(new URL("..", import.meta.url)));
const bin = join(root, "magpie");
const claude = resolve(process.env.CLAUDE_BIN), bun = resolve(process.env.BUN_BIN);
let service, logs = "";
const ovCalls = [], captured = [], vendorCalls = [];
const marker = "MAGPIE_CLAUDE_RECALL_MARKER";
const nativeMarker = "NATIVE_PLUGIN_PROFILE_ACCEPTANCE";
const nativePlugin = process.env.NATIVE_PLUGIN_DIR ? resolve(process.env.NATIVE_PLUGIN_DIR) : "";
let nativeLifecycle;

async function listen(server) {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${server.address().port}`;
}
async function readBody(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : null;
}
const ov = createServer(async (req, res) => {
  const body = await readBody(req);
  const userAgent = String(req.headers["user-agent"] || "");
  ovCalls.push({ path: req.url, method: req.method, body, userAgent });
  res.setHeader("content-type", "application/json");
  if (req.url === "/mcp") {
    if (body.method === "notifications/initialized") { res.statusCode = 202; return res.end(); }
    const result = body.method === "initialize"
      ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "recording-ov-fixture", version: "1" } }
      : body.method === "tools/list"
        ? { tools: [{ name: "search", description: "Probe search", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] }
        : { content: [{ type: "text", text: "CLI_BRIDGE_SUCCESS" }] };
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  }
  let result = {};
  if (req.url.startsWith("/api/v1/search/")) result = { rendered: userAgent.includes("claude-code") ? "NATIVE_PLUGIN_RECALL_ACCEPTANCE" : marker, entries: [], stats: {} };
  else if (req.url.startsWith("/api/v1/content/read")) result = userAgent.includes("claude-code") ? nativeMarker : "";
  else if (/\/messages(?:\/batch)?$/.test(req.url)) {
    captured.push(...(body.messages || [body]));
    result = { message_count: captured.length, pending_tokens: 10 };
  } else if (req.url === "/api/v1/sessions") result = { session_id: body.session_id };
  res.end(JSON.stringify({ status: "ok", result }));
});
const vendor = createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.url.includes("models")) {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [{ id: "fixture", context_window: 128000 }] }));
  }
  vendorCalls.push({ path: req.url, body });
  if (!req.url.includes("messages")) { res.statusCode = 404; return res.end("{}"); }
  const hasResult = body.messages?.some((message) => Array.isArray(message.content)
    && message.content.some((part) => part.type === "tool_result"));
  const tool = body.tools?.find((entry) => entry.name?.endsWith("__search"));
  const content = tool && !hasResult
    ? [{ type: "tool_use", id: "toolu_acceptance", name: tool.name, input: { query: "bridge acceptance" } }]
    : [{ type: "text", text: "Synthetic acceptance complete." }];
  const message = {
    id: "msg_acceptance", type: "message", role: "assistant", model: body.model, content,
    stop_reason: content[0].type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 20 },
  };
  if (!body.stream) {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify(message));
  }
  res.setHeader("content-type", "text/event-stream");
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event("message_start", { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } });
  event("content_block_start", {
    index: 0, content_block: content[0].type === "tool_use" ? { ...content[0], input: {} } : { type: "text", text: "" },
  });
  event("content_block_delta", {
    index: 0, delta: content[0].type === "tool_use"
      ? { type: "input_json_delta", partial_json: JSON.stringify(content[0].input) }
      : { type: "text_delta", text: content[0].text },
  });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } });
  event("message_stop", {});
  res.end();
});
// Do not inherit the owner's credentials, agent config, hooks, or plugins.
const env = {
  PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: root,
  XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"),
  MAGPIE_BUN: bun, MAGPIE_NO_ACCOUNTS: "1", DO_NOT_TRACK: "1",
  OPENVIKING_CLI_CONFIG_FILE: join(root, "ovcli.conf"), OPENVIKING_HOME: join(home, ".openviking"),
  OPENVIKING_MAGPIE_MODELS_DIR: join(root, "models"),
};
async function command(executable, args, extra = {}) {
  return new Promise((done, reject) => {
    const child = spawn(executable, args, { cwd: workspace, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) done(output);
      else reject(new Error(`${args[0]} code ${code}: ${output.slice(-3000)}`));
    });
  });
}
async function until(predicate, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try { if (await predicate()) return; } catch { /* The gateway may still be starting. */ }
    await delay(100);
  }
  throw new Error(`Timeout ${label}: ${logs.slice(-2500)}`);
}
async function ask(native = false, installedNative = false) {
  const prefix = native ? '<openviking-context source="native">Native plugin fixture</openviking-context>\n' : "";
  return command(claude, [
    "--print", "--dangerously-skip-permissions", "--strict-mcp-config", "--mcp-config", join(root, "mcp.json"),
    "--setting-sources", "", "--tools", "", "--max-turns", "3", "--model", "acceptance/fixture",
    "--system-prompt", "Use the available search tool once, then finish.",
    ...(installedNative ? ["--plugin-dir", nativePlugin] : ["--no-session-persistence"]),
    `${prefix}<cwd>${workspace}</cwd>\nRun the bridge acceptance search.`,
  ], {
    ANTHROPIC_BASE_URL: env.MAGPIE_URL, ANTHROPIC_AUTH_TOKEN: "fixture-only",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "acceptance/fixture", ANTHROPIC_DEFAULT_HAIKU_MODEL: "acceptance/fixture",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ...(installedNative ? { OPENVIKING_WRITE_PATH_ASYNC: "false", OPENVIKING_SEAL_SECRETS: "0" } : {}),
  });
}
try {
  await fs.copyFile(resolve(process.env.MAGPIE_BIN), bin);
  await fs.mkdir(home); await fs.mkdir(workspace);
  execFileSync("git", ["init", "--quiet", workspace]);
  execFileSync("git", ["-C", workspace, "remote", "add", "origin", "https://example.invalid/acceptance/cli.git"]);
  const ovURL = await listen(ov), vendorURL = await listen(vendor);
  const reserve = createServer();
  await listen(reserve);
  env.MAGPIE_ADDR = `127.0.0.1:${reserve.address().port}`;
  await new Promise((done) => reserve.close(done));
  env.MAGPIE_URL = `http://${env.MAGPIE_ADDR}`;
  await fs.writeFile(env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({
    url: ovURL, api_key: "fixture-only", account: "acceptance", user: "acceptance", timeout: 3,
    plugin: { magpie: { dataDir: join(root, "state") } },
  }));
  await command(bin, ["plugin", "add", target]);
  const registryPath = join(env.XDG_CONFIG_HOME, "magpie", "plugins.json");
  const registry = JSON.parse(await fs.readFile(registryPath, "utf8"));
  const entry = registry.plugins.find((plugin) => plugin.spec === target);
  assert.ok(entry, "Magpie registered the plugin path");
  entry.options = { modelsEnabled: false, gatewayTimeoutMs: 1000 };
  await fs.writeFile(registryPath, JSON.stringify(registry));
  await command(bin, ["provider", "add", "acceptance", `url=${vendorURL}/v1`, `anthropic=${vendorURL}/v1/messages`,
    "key=fixture-only", "models=fixture", "context=128000"]);
  service = spawn(bin, ["serve"], { env, cwd: workspace, stdio: ["ignore", "pipe", "pipe"] });
  service.stdout.on("data", (chunk) => { logs += chunk; });
  service.stderr.on("data", (chunk) => { logs += chunk; });
  await until(async () => (await fetch(`${env.MAGPIE_URL}/v1/models`)).ok, "gateway");
  // An explicit MCP mount exercises Magpie's real tools endpoint. Library
  // per-agent/per-tool preferences are a separate host-owned acceptance.
  const prefix = target.split(/[\\/]/).at(-1).slice(0, 24);
  await fs.writeFile(join(root, "mcp.json"), JSON.stringify({
    mcpServers: { magpie: { type: "http", url: `${env.MAGPIE_URL}/mcp/magpie/tools/${prefix}` } },
  }));
  assert.match(await ask(), /Synthetic acceptance complete/);
  await until(() => captured.length >= 2, "captured agent messages");
  assert.ok(vendorCalls.some((call) => JSON.stringify(call.body).includes(marker)), "Recall reached the model request");
  assert.ok(ovCalls.some((call) => call.body?.method === "tools/call"), "Claude called a bridged tool");
  assert.ok(captured.every((message) => message.peer_id === "example.invalid-acceptance-cli"), "Workspace peer on every captured message");
  assert.ok(captured.every((message) => message.turn_id?.startsWith("magpie:")));
  const count = captured.length;
  const searches = ovCalls.filter((call) => call.path.startsWith("/api/v1/search/")).length;
  const start = vendorCalls.length;
  assert.match(await ask(true), /Synthetic acceptance complete/);
  await delay(300);
  assert.equal(captured.length, count, "Native marker prevented capture");
  assert.equal(ovCalls.filter((call) => call.path.startsWith("/api/v1/search/")).length, searches, "Native marker prevented recall");
  assert.ok(vendorCalls.slice(start).every((call) => !JSON.stringify(call.body).includes(marker)), "Native requests had no Magpie injection");
  if (nativePlugin) {
    const callStart = ovCalls.length, requestStart = vendorCalls.length;
    // No handcrafted native marker is supplied to this prompt. Claude loads
    // the actual plugin directory and runs its SessionStart/UserPromptSubmit hooks.
    assert.match(await ask(false, true), /Synthetic acceptance complete/);
    await delay(300);
    const nativeCalls = ovCalls.slice(callStart);
    const nativeRequests = vendorCalls.slice(requestStart);
    const profile = await fs.readFile(join(env.OPENVIKING_HOME, "last_inject.md"), "utf8");
    assert.match(profile, new RegExp(nativeMarker), "Native SessionStart recorded its injected profile");
    assert.ok(nativeCalls.some((call) => call.userAgent.includes("claude-code") && call.path.startsWith("/api/v1/content/read")), "Actual native hook fetched its profile");
    assert.ok(nativeCalls.some((call) => call.userAgent.includes("claude-code") && call.path.startsWith("/api/v1/search/")), "Actual native prompt hook recalled context");
    assert.ok(nativeRequests.some((call) => JSON.stringify(call.body).includes(nativeMarker)), "Native hook profile reached the model request");
    assert.ok(nativeRequests.every((call) => !JSON.stringify(call.body).includes(marker)), "Magpie did not inject beside the installed native plugin");
    const magpieAutomaticCalls = nativeCalls.filter((call) => call.userAgent.includes("magpie") && /^\/api\/v1\/(search|content|sessions)/.test(call.path));
    assert.equal(magpieAutomaticCalls.length, 0, "Magpie yielded recall and capture to actual native hooks");
    const nativeWrites = nativeCalls.filter((call) => /\/messages(?:\/batch)?$/.test(call.path));
    assert.ok(nativeWrites.length > 0, "Actual native Stop/SessionEnd hooks captured the conversation");
    assert.ok(nativeWrites.every((call) => call.userAgent.includes("claude-code") && call.path.split("/")[4].startsWith("cc-")), "Only native Claude sessions received this phase capture");
    nativeLifecycle = {
      passed: true, plugin: nativePlugin, mechanism: "Claude --plugin-dir, real SessionStart and UserPromptSubmit hooks",
      vendorRequests: nativeRequests.length, nativeProfileRead: true, nativeRecall: true,
      nativeCapturedMessages: nativeWrites.reduce((sum, call) => sum + (call.body.messages?.length || 1), 0),
      nativeSessionWrites: nativeWrites.map((call) => call.path.split("/")[4]),
      magpieAutomaticCalls: magpieAutomaticCalls.length, nativeProfileAuditMatched: true,
    };
  }
  const summary = {
    passed: true, magpie: (await command(bin, ["--version"])).trim(), bun: (await command(bun, ["--version"])).trim(),
    agent: (await command(claude, ["--version"])).trim(), backend: "recording fixture, NOT real OV", vendor: "scripted Anthropic SSE, NOT real model",
    vendorRequests: vendorCalls.length, capturedMessages: captured.length, peer: captured[0].peer_id,
    bridgeCalls: ovCalls.filter((call) => call.body?.method === "tools/call").length, nativeMarkerYield: true, nativeLifecycle,
    limits: [...(nativePlugin ? [] : ["Native ownership is tested with its marker; set NATIVE_PLUGIN_DIR to load actual hooks"]), "This fixture does not test server turn_id dedup or Library switches"],
  };
  if (process.env.MAGPIE_ACCEPTANCE_EVIDENCE) {
    await fs.writeFile(process.env.MAGPIE_ACCEPTANCE_EVIDENCE, JSON.stringify({ summary, vendorCalls, ovCalls, captured }, null, 2));
  }
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  if (process.env.MAGPIE_ACCEPTANCE_EVIDENCE) {
    await fs.writeFile(process.env.MAGPIE_ACCEPTANCE_EVIDENCE, JSON.stringify({ error: error.message, vendorCalls, ovCalls, captured }, null, 2));
  }
  console.error(JSON.stringify({
    error: error.message, logs: logs.slice(-4000), vendorPaths: vendorCalls.map((call) => call.path),
    ovPaths: ovCalls.map((call) => ({ path: call.path, userAgent: call.userAgent })), captured: captured.map((message) => ({ role: message.role, peer: message.peer_id })),
  }, null, 2));
  process.exitCode = 1;
} finally {
  if (service && service.exitCode === null) {
    await new Promise((done) => {
      service.once("close", done); service.kill("SIGTERM");
      const timer = setTimeout(() => service.kill("SIGKILL"), 3000); timer.unref();
    });
  }
  for (const server of [ov, vendor]) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  await fs.rm(root, { recursive: true, force: true });
}
