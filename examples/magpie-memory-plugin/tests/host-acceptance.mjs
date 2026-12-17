// Opt-in real Magpie Bun host acceptance. The OV endpoint below is a recording
// fixture, not an OpenViking server or a real model. All state is disposable.
// BUN_BIN=/path/to/bun MAGPIE_PLUGIN_HOST=/checkout/internal/plugin/host.js \
//   node examples/magpie-memory-plugin/tests/host-acceptance.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

assert.ok(process.env.MAGPIE_PLUGIN_HOST, "Set MAGPIE_PLUGIN_HOST to official internal/plugin/host.js");
const bun = process.env.BUN_BIN || "bun";
const target = resolve(process.env.MAGPIE_PLUGIN_TARGET || fileURLToPath(new URL("..", import.meta.url)));
const root = await mkdtemp(join(tmpdir(), "ov-magpie-host-acceptance-"));
const home = join(root, "home"), workspace = join(root, "workspace"), cfgPath = join(root, "ovcli.conf");
const calls = [], messages = [], hostEvents = [], pending = new Map();
let child, lines, sequence = 0, stderr = "";
const marker = "MAGPIE_HOST_RECALL_ACCEPTANCE";
const toolSchema = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
const server = createServer(async (req, res) => {
  let raw = ""; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  calls.push({ path: req.url, method: req.method, body, peer: req.headers["x-openviking-actor-peer"] });
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/mcp") {
    if (body.method === "notifications/initialized") { res.statusCode = 202; return res.end(); }
    const result = body.method === "initialize"
      ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "recording-fixture", version: "1" } }
      : body.method === "tools/list" ? { tools: [{ name: "search", description: "Recording fixture search", inputSchema: toolSchema }] }
      : { content: [{ type: "text", text: "BRIDGED_TOOL_ACCEPTANCE" }] };
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  }
  let result = {};
  if (req.url.startsWith("/api/v1/search/")) result = { rendered: marker, entries: [], stats: {} };
  else if (req.url.startsWith("/api/v1/content/read")) result = "";
  else if (/\/messages(?:\/batch)?$/.test(req.url)) {
    messages.push(...(body.messages || [body]));
    result = { session_id: req.url.split("/")[4], message_count: messages.length, pending_tokens: 10 };
  }
  else if (req.url === "/api/v1/sessions") result = { session_id: body.session_id };
  else if (req.url.startsWith("/api/v1/sessions/")) result = { session_id: req.url.split("/")[4], messages: [], pending_tokens: 10 };
  res.end(JSON.stringify({ status: "ok", result }));
});

async function rpc(method, params) {
  const id = ++sequence;
  let timer;
  try {
    return await new Promise((done, reject) => {
      timer = setTimeout(() => { pending.delete(id); reject(new Error(`Host ${method} timed out: ${stderr.slice(-1500)}`)); }, 15000);
      pending.set(id, { done, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  } finally { clearTimeout(timer); pending.delete(id); }
}
async function until(predicate, label) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (predicate()) return; await delay(25); }
  throw new Error(`Timed out: ${label}; paths=${calls.map((c) => c.path).join(",")}; events=${JSON.stringify(hostEvents)}`);
}
function context(session, patch = {}) {
  return { origin: "local", session, agent: "acceptance-agent", protocol: "chat", query: "Recall the acceptance marker", cwd: workspace, ...patch };
}
const body = (content = "Recall the acceptance marker") => ({ model: "fixture", stream: false, messages: [{ role: "user", content }], tools: [] });
async function begin(session, wire = body(), patch = {}) {
  const start = performance.now();
  const run = await rpc("gatewayRequest", { operation: "begin", body: wire, context: context(session, patch) });
  return { ...run, elapsedMs: performance.now() - start };
}
async function finish(run, wire) {
  await rpc("gatewayRequest", { operation: "finish", id: run.id, token: run.token, success: true, request: wire,
    reply: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Synthetic assistant reply" } }] } });
}
try {
  await mkdir(home); await mkdir(workspace);
  execFileSync("git", ["init", "--quiet", workspace]);
  execFileSync("git", ["-C", workspace, "remote", "add", "origin", "https://example.invalid/acceptance/project.git"]);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const config = { url: `http://127.0.0.1:${server.address().port}`, api_key: "fixture-only", user: "acceptance", account: "acceptance", timeout: 1,
    plugin: { magpie: { dataDir: join(root, "state"), recallRewrite: "off", autoCapture: true } } };
  await writeFile(cfgPath, JSON.stringify(config));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: root,
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
    OPENVIKING_CLI_CONFIG_FILE: cfgPath, OPENVIKING_HOME: join(home, ".openviking"),
    OPENVIKING_MAGPIE_MODELS_DIR: join(root, "models"), MAGPIE_NO_ACCOUNTS: "1", DO_NOT_TRACK: "1" };
  const benchmark = join(root, "peer-benchmark.mjs");
  const deep = join(workspace, ...Array.from({ length: 15 }, (_, i) => `level-${i}`));
  await mkdir(deep, { recursive: true });
  await writeFile(benchmark, `
    import { resolveWorkspaceIdentity } from ${JSON.stringify(pathToFileURL(join(target, "shared/workspace-identity.mjs")).href)};
    const samples = [];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      resolveWorkspaceIdentity({ cwd: ${JSON.stringify(deep)}, cache: false });
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    console.log(JSON.stringify({ iterations: samples.length, directoryDepth: 15, cache: false,
      p50Ms: samples[500], p95Ms: samples[950], maxMs: samples.at(-1) }));
  `);
  const peerBenchmark = JSON.parse(execFileSync(bun, [benchmark], { env, encoding: "utf8" }));
  child = spawn(bun, [resolve(process.env.MAGPIE_PLUGIN_HOST)], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { for (const entry of pending.values()) entry.reject(error); });
  lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { for (const entry of pending.values()) entry.reject(new Error("Non-RPC stdout from real host")); return; }
    const entry = pending.get(message.id);
    if (!entry) { hostEvents.push(message); return; }
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message)); else entry.done(message.result);
  });
  const spec = "openviking-acceptance";
  const init = await rpc("init", { directory: root, authPath: join(root, "auth.json"), plugins: [{ spec, target,
    gateway: join(target, "hooks.mjs"), options: { gatewayTimeoutMs: 1000, modelsEnabled: false } }] });
  assert.equal(init.plugins[0].error, undefined, JSON.stringify(init));
  assert.deepEqual(init.plugins[0].tools.map((tool) => tool.name), ["search"]);
  assert.deepEqual(init.plugins[0].tools[0].schema, toolSchema);
  assert.deepEqual(calls.filter((c) => c.path === "/mcp").map((c) => c.body.method), ["initialize", "notifications/initialized", "tools/list"]);
  const tool = await rpc("tool", { spec, name: "search", args: { query: "probe" }, ms: 2000, agent: "acceptance-agent" });
  assert.match(tool.text, /BRIDGED_TOOL_ACCEPTANCE/);
  assert.equal(calls.find((c) => c.body?.method === "tools/call").body.params.arguments.query, "probe");
  const plain = body(), run = await begin("plain-session", plain);
  assert.match(JSON.stringify(run.body), new RegExp(marker));
  assert.deepEqual(run.body.tools, plain.tools);
  assert.ok(run.elapsedMs < 1000, `Hook took ${run.elapsedMs} ms`);
  await finish(run, plain);
  await until(() => messages.length >= 2 && calls.some((c) => c.method === "PATCH" && c.path.endsWith("/config")), "capture and server commit policy");
  assert.ok(messages.every((m) => m.peer_id === "example.invalid-acceptance-project"));
  assert.ok(messages.every((m) => m.turn_id?.startsWith("magpie:")));
  assert.ok(!JSON.stringify(messages).includes(marker), "Injected recall must not be captured");
  assert.equal(calls.filter((c) => c.path.endsWith("/commit")).length, 0);
  const settled = messages.length;
  const nativeStart = calls.length;
  const nativeWire = body('<openviking-context source="native">Owned by native plugin.</openviking-context>\nA synthetic question');
  const native = await begin("native-session", nativeWire);
  assert.equal(native.unchanged, true);
  await finish(native, nativeWire);
  await delay(100);
  assert.equal(calls.length, nativeStart, "Native-owned turn must not recall or capture");
  const later = await begin("native-session", body("A later turn without the tag"));
  assert.equal(later.unchanged, true);
  await finish(later, body("A later turn without the tag"));
  await delay(100);
  assert.equal(messages.length, settled);
  console.log(JSON.stringify({ result: "passed", runtime: execFileSync(bun, ["--version"], { encoding: "utf8" }).trim(),
    host: resolve(process.env.MAGPIE_PLUGIN_HOST), backend: "recording fixture, NOT real OpenViking", models: "none",
    dynamicTools: init.plugins[0].tools.map((t) => t.name), capturedMessages: messages.length, peer: messages[0].peer_id,
    hookElapsedMs: Math.round(run.elapsedMs * 100) / 100, peerBenchmark, nativeOwnershipPersists: true, perTurnCommit: false,
    limits: ["CLI/gateway and Library switches are not exercised by direct host RPC", "Server turn_id dedup is not tested by this recording fixture"] }, null, 2));
} finally {
  lines?.close();
  if (child && child.exitCode === null) {
    await new Promise((done) => { child.once("close", done); child.kill("SIGTERM"); const timer = setTimeout(() => child.kill("SIGKILL"), 1000); timer.unref(); });
  }
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(root, { recursive: true, force: true });
}
