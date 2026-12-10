import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../../index.js";
import { memoryOpenVikingConfigSchema, toFlowConfig } from "../../config.js";
import { createFlowRuntime } from "../../flow-runtime.js";
import { createMemoryOpenVikingContextEngine } from "../../context-engine.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function server() {
  const requests: Array<{ path: string; headers: any; body: any }> = [];
  const mode = { captureStatus: 200 };
  const http = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const path = new URL(req.url!, "http://localhost").pathname;
    requests.push({ path, headers: req.headers, body });
    let result: any = {};
    if (path.endsWith("/content/read")) result = "- prefers concise answers";
    if (path.endsWith("/search/recall") || path.endsWith("/search/search")) result = { rendered: "Relevant context: jasmine tea", entries: [], stats: {} };
    res.statusCode = path.endsWith("/messages/batch") ? mode.captureStatus : 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(res.statusCode === 200 ? { status: "ok", result } : { status: "error", error: { message: "test refusal" } }));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { http.closeAllConnections(); http.close(() => resolve()); }));
  const root = await mkdtemp(join(tmpdir(), "openclaw-flow-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  return { url: `http://127.0.0.1:${(http.address() as any).port}`, root, requests, mode };
}

const messages = [
  { role: "user", content: "Remember that jasmine tea is my preference.", __openclaw: { senderId: "alice:1", senderIsOwner: true } },
  { role: "assistant", content: "I have recorded your preference." },
  { role: "user", content: "Remember that coffee is my preference.", __openclaw: { senderId: "bob:2" } },
];

it("runs registered hooks and durable capture with per-message peers, then commits at compaction", async () => {
  const s = await server();
  vi.stubEnv("OPENCLAW_STATE_DIR", s.root);
  vi.stubEnv("OPENVIKING_EXTRA_HEADERS", JSON.stringify({ "X-Gateway": "wrong-global-config" }));
  const hooks = new Map<string, any>();
  const engines = new Map<string, any>();
  const resolvers: any[] = [];
  const commands: any[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  plugin.register({
    runtime: { version: "2026.8.1" }, logger,
    config: { plugins: { entries: { openviking: { hooks: { allowConversationAccess: true } } } } },
    pluginConfig: { baseUrl: s.url, apiKey: "test-only", headers: { "X-Gateway": "openclaw" }, peer_role: "sender" },
    on: (event, callback) => { hooks.set(event, callback); },
    registerContextEngine: (id, factory) => { engines.set(id, factory()); },
    registerMcpServerConnectionResolver: (resolver) => { resolvers.push(resolver); },
    registerCommand: (command) => { commands.push(command); },
  });
  const ctx = { sessionId: "session-a", sessionKey: "agent:main:room", senderId: "alice:1" };
  await hooks.get("session_start")({}, ctx);
  const prompt = { currentUserMessageId: "admission", currentUserMessage: "What do you know about my tea preference?" };
  const recalled = await hooks.get("before_prompt_build")(prompt, ctx);
  expect(recalled.prependContext).toContain("<openviking-context");
  expect(recalled.prependContext).toContain("jasmine tea");
  expect(await hooks.get("before_prompt_build")(prompt, ctx)).toEqual(recalled);
  const engine = engines.get("openviking");
  expect(await engine.commitTurn({ ...ctx, advancementKey: "turn-a", messages })).toEqual({ status: "committed" });
  expect(await engine.commitTurn({ ...ctx, advancementKey: "turn-a", messages })).toEqual({ status: "committed" });
  const sent = s.requests.filter((request) => request.path.endsWith("/messages/batch"));
  expect(sent).toHaveLength(1);
  expect(sent[0].body.messages.map((message: any) => message.peer_id)).toEqual(["alice_1", undefined, "bob_2"]);
  expect(sent[0].body.messages.map((message: any) => message.turn_id)).toEqual(["turn-a#0", "turn-a#1", "turn-a#2"]);
  const recall = s.requests.find((request) => request.path.endsWith("/search/recall") || request.path.endsWith("/search/search"))!;
  expect(recall.headers["x-openviking-actor-peer"]).toBe("alice_1");
  expect(recall.body.peer_scope).toBe("actor");
  expect(s.requests.every((request) => request.headers["x-gateway"] === "openclaw")).toBe(true);
  await hooks.get("before_compaction")({ messages }, ctx);
  await hooks.get("after_compaction")({}, ctx);
  expect(s.requests.filter((request) => request.path.endsWith("/commit"))).toHaveLength(1);
  expect(s.requests.filter((request) => request.path.endsWith("/messages/batch"))).toHaveLength(1);
  expect(resolvers[0].resolve({ requesterSenderId: "alice:1" }).headers["X-OpenViking-Actor-Peer"]).toBe("alice_1");
  expect(commands.map((command) => command.name)).toEqual(["ov-status"]);
  expect((await commands[0].handler()).text).toContain("connected");
});

it.each([503, 401])("leaves a turn the server did not take (%i) in the host outbox, without an offline queue", async (status) => {
  const s = await server();
  const cfg = toFlowConfig(memoryOpenVikingConfigSchema.parse({ baseUrl: s.url, peer_role: "sender" }), s.root);
  const logger = { warn: vi.fn(), debug: vi.fn() };
  const engine = createMemoryOpenVikingContextEngine({ flow: createFlowRuntime(cfg, logger), logger });
  s.mode.captureStatus = status;
  await expect(engine.commitTurn({ sessionId: "held", advancementKey: "h", messages })).rejects.toThrow("not accepted");
  expect(await readdir(cfg.pendingDir as string).catch(() => [])).toEqual([]);
  s.mode.captureStatus = 200;
  await expect(engine.commitTurn({ sessionId: "held", advancementKey: "h", messages })).resolves.toEqual({ status: "committed" });
  const uploads = s.requests.filter((request) => request.path.endsWith("/messages/batch") && request.path.includes("held"));
  expect(uploads.at(-1)!.body.messages).toHaveLength(messages.length);
});

it("does not expose an ungranted recall hook, and warns while preserving capture and setup", async () => {
  const hooks: string[] = [];
  const warn = vi.fn();
  const registerContextEngine = vi.fn();
  const registerCli = vi.fn();
  plugin.register({ runtime: { version: "2026.8.1" }, logger: { warn, info: vi.fn(), error: vi.fn() }, pluginConfig: { peer_role: "none" }, on: (event) => { hooks.push(event); }, registerContextEngine, registerMcpServerConnectionResolver: vi.fn(), registerCli });
  expect(hooks).not.toContain("before_prompt_build");
  expect(registerContextEngine).toHaveBeenCalledOnce();
  expect(registerCli).toHaveBeenCalledOnce();
  expect(warn.mock.calls.flat().join(" ")).toContain("conversation access");
});
