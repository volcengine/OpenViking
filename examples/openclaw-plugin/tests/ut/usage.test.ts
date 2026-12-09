import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../../index.js";
import { memoryOpenVikingConfigSchema, toFlowConfig } from "../../config.js";
import { registerOpenVikingPromptRecallHook } from "../../plugin/openviking-prompt-recall-hook.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("usage tracking is opt in and explicit env false overrides config true", () => {
  vi.stubEnv("OPENVIKING_RECALL_TRACK_USAGE", "");
  expect(memoryOpenVikingConfigSchema.parse({}).recallTrackUsage).toBe(false);
  expect(toFlowConfig(memoryOpenVikingConfigSchema.parse({ recallTrackUsage: true })).recallTrackUsage).toBe(true);
  vi.stubEnv("OPENVIKING_RECALL_TRACK_USAGE", "false");
  expect(memoryOpenVikingConfigSchema.parse({ recallTrackUsage: true }).recallTrackUsage).toBe(false);
  vi.stubEnv("OPENVIKING_RECALL_TRACK_USAGE", "true");
  expect(memoryOpenVikingConfigSchema.parse({}).recallTrackUsage).toBe(true);
});

it("reports only the final prompt context and retains cached delivery after telemetry failure", async () => {
  let callback: any;
  const usage = { sources: [{ uri: "viking://resources/a.md", text: "recall" }], turnId: "t1" };
  const output = { context: "<openviking-context>recall</openviking-context>", usage };
  const flow = {
    prepare: (input: any) => ({ ...input, peer: "alice" }), rememberUsageTurn: vi.fn(),
    run: vi.fn().mockResolvedValue({ output, outcome: {} }),
    reportUsage: vi.fn().mockRejectedValue(new Error("unavailable")),
  };
  const warn = vi.fn();
  registerOpenVikingPromptRecallHook({ on: (_event, handler) => { callback = handler; } }, flow as any,
    { recallTrackUsage: true, recallTimeoutMs: 1000 }, { warn });
  const input = { currentUserMessageId: "admitted", currentUserMessage: "what do I prefer?" };
  const ctx = { sessionId: "s1" };
  const expected = { prependContext: output.context };
  expect(await callback(input, ctx)).toEqual(expected);
  expect(await callback(input, ctx)).toEqual(expected);
  expect(flow.run).toHaveBeenCalledOnce();
  expect(flow.reportUsage).toHaveBeenCalledWith(usage, output.context);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("usage_report_failed"));
});

it("counts delivered profiles, recall and final MCP results once per turn through batch tags", async () => {
  vi.stubEnv("OPENVIKING_RECALL_TRACK_USAGE", "");
  const root = await mkdtemp(join(tmpdir(), "openclaw-usage-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const requests: Array<{ path: string; body: any; peer?: string }> = [];
  const recallUri = "viking://resources/tea.md";
  const toolUri = "viking://resources/tool.md";
  const profileUri = "viking://user/test-user/memories/profile.md";
  const http = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const url = new URL(req.url!, "http://localhost");
    requests.push({ path: url.pathname, body, peer: req.headers["x-openviking-actor-peer"] as string });
    let result: any = {};
    if (url.pathname.endsWith("/system/status")) result = { user: "test-user" };
    if (url.pathname.endsWith("/fs/ls")) result = [];
    if (url.pathname.endsWith("/content/read")) result = url.searchParams.get("uri") === profileUri ? "Prefers concise replies." : "";
    if (url.pathname.endsWith("/search/search") || url.pathname.endsWith("/search/recall")) {
      result = { rendered: `<memory uri="${recallUri}" detail="content">Prefers tea.</memory>`,
        entries: [{ uri: recallUri, content: "Prefers tea.", detail: "content" }], stats: {} };
    }
    if (url.pathname.endsWith("/content/batch_set_tags")) result = { items: body.uris.map((uri: string) => ({ uri, tags_updated: true })), failed: [] };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ status: "ok", result }));
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { http.closeAllConnections(); http.close(() => resolve()); }));
  const hooks = new Map<string, any>();
  plugin.register({
    pluginConfig: { baseUrl: `http://127.0.0.1:${(http.address() as any).port}`, recallTrackUsage: true, autoCapture: false },
    config: { plugins: { entries: { openviking: { hooks: { allowConversationAccess: true } } } } },
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
    on: (event, handler) => { hooks.set(event, handler); },
    registerContextEngine: vi.fn(), registerMcpServerConnectionResolver: vi.fn(),
  });
  const ctx = { sessionId: "F55C59B6-B213-43ED-A993-012C71F5DA4D", sessionKey: "agent:main:usage", runId: "run-1", senderId: "alice:1" };
  const prompt = { currentUserMessageId: "admit-1", currentUserMessage: "What do I prefer to drink?" };
  const answer = await hooks.get("before_prompt_build")(prompt, ctx);
  expect(answer.prependContext).toContain("Prefers concise replies.");
  expect(answer.prependContext).toContain("Prefers tea.");
  expect(await hooks.get("before_prompt_build")(prompt, ctx)).toEqual(answer);
  const toolCtx = { sessionKey: ctx.sessionKey, runId: ctx.runId, toolName: "openviking__read" };
  const event = { toolName: "openviking__read", params: { uri: toolUri }, result: { content: [{ type: "text", text: "Tool document body." }] } };
  const before = JSON.stringify(event);
  expect(await hooks.get("after_tool_call")(event, toolCtx)).toBeUndefined();
  expect(JSON.stringify(event)).toBe(before);
  await hooks.get("after_tool_call")(event, toolCtx);
  await hooks.get("after_tool_call")({ ...event, params: { uri: "viking://resources/error.md" }, error: "failed" }, toolCtx);
  await hooks.get("after_tool_call")({ toolName: "openviking__search", params: {}, result: { content: [{ type: "text", text: `Source: viking://resources/pointer.md` }] } }, { ...toolCtx, toolName: "openviking__search" });
  const writes = requests.filter(request => request.path.endsWith("/content/batch_set_tags"));
  expect(writes.flatMap(request => request.body.uris).sort()).toEqual([profileUri, recallUri, toolUri].sort());
  expect(writes.every(request => request.peer === "alice_1")).toBe(true);
  for (const request of writes) expect(request.body).toMatchObject({ tags: ["use_count+=1"], mode: "append", recursive: false });
});
