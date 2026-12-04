import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { decode, cleanText } from "../../decode.mjs";
import host, { actorPeer, sessionId } from "../../host.mjs";
import { createMemoryOpenVikingContextEngine } from "../../context-engine.js";
import { createMcpConnectionResolver } from "../../mcp-connection.js";
import { registerOpenVikingPromptRecallHook } from "../../plugin/openviking-prompt-recall-hook.js";
import { registerOpenVikingLifecycleHooks } from "../../plugin/openviking-lifecycle-hooks.js";

const messages = JSON.parse(readFileSync(new URL("../fixtures/persisted-turn.json", import.meta.url), "utf8"));
const decodeTurn = (cfg: Record<string, unknown>, cursor: unknown = {}) => decode({ text: "", notes: [], cursor, payload: { messages, advancementKey: "admit-1", peer: "agent_main" }, cfg });

describe("OpenClaw message decoding", () => {
  it("uses each persisted sender, including the owner, and never stamps synthetic/tool/assistant turns", () => {
    const first = decodeTurn({ peer_role: "sender", peer_prefix: "chat" });
    expect(first.turns.map((turn) => (turn as any).peer)).toEqual(["chat_alice_1", undefined, undefined, "chat_bob_2", undefined, undefined]);
    expect(first.turns[0].content).toBe("Remember I prefer jasmine tea.");
    expect(first.turns.map((turn) => turn.turnId)).toEqual(messages.map((_: unknown, i: number) => `admit-1#${i}`));
    expect(first.turns[1].payload?.content).toEqual(messages[1].content);
    expect(first.turns[2].payload).toMatchObject({ role: "toolResult", toolCallId: "call-1", toolName: "openviking__search" });
    expect(decodeTurn({ peer_role: "sender" }, first.cursorAfter(3)).turns).toHaveLength(3);
    expect(decodeTurn({ peer_role: "sender" }, first.cursorAfter(6)).turns).toEqual([]);
  });
  it("keeps assistant mode and explicit none, and strips compactor envelopes", () => {
    expect(decodeTurn({ peer_role: "assistant" }).turns.map((turn) => (turn as any).peer)).toEqual([undefined, "agent_main", undefined, undefined, "agent_main", undefined]);
    expect(decodeTurn({ peer_role: "none" }).turns.every((turn) => !(turn as any).peer)).toBe(true);
    expect(cleanText("System: [2026-11-30] Compacted [Mon 2026-11-30 12:00 UTC] actual request")).toBe("actual request");
  });
  it("keeps server session identities and explicit no-directory reads", () => {
    const uuid = "F55C59B6-B213-43ED-A993-012C71F5DA4D";
    expect(sessionId(uuid, "agent:main:room")).toBe(uuid.toLowerCase());
    expect(sessionId("other", "agent:main:room")).toMatch(/^[a-f0-9]{64}$/);
    expect(host.read("commitTurn", { sessionId: uuid }, {} as any)).toMatchObject({ cwd: null, peer: "", session: uuid.toLowerCase() });
    expect(actorPeer({ senderId: "owner:id" }, { peer_role: "sender" })).toBe("owner_id");
    expect(actorPeer({}, { peer_role: "sender", peerId: "must-not-fallback" })).toBe("");
  });
});

function fakeFlow(outcome: Record<string, unknown> = {}) {
  return { prepare: (input: any) => ({ ...input, peer: input.senderId || "" }), run: vi.fn(async () => ({ output: {}, outcome })) } as any;
}

describe("durable context-engine shell", () => {
  it.each([{ capture: { sent: 2, queued: 0, held: 0 } }, { capture: { sent: 0, queued: 2, held: 0 } }, {}])("acknowledges sent, queued or empty turns: %j", async (outcome) => {
    const flow = fakeFlow(outcome);
    const engine = createMemoryOpenVikingContextEngine({ hostVersion: "2026.9.3", flow, logger: { warn: vi.fn() } });
    const input = { sessionId: "s", advancementKey: "k", messages };
    expect(await engine.commitTurn(input)).toEqual({ status: "committed" });
    expect(await engine.commitTurn(input)).toEqual({ status: "committed" });
    expect(engine.info.ownsCompaction).toBe(false);
    expect((await engine.assemble({ messages })).messages).toBe(messages);
  });
  it.each([{ error: "lock_timeout" }, { error: "transcript_unreadable" }, { capture: { held: 1 } }])("leaves unaccepted turns in the host outbox: %j", async (outcome) => {
    const engine = createMemoryOpenVikingContextEngine({ hostVersion: "2026.9.3", flow: fakeFlow(outcome), logger: { warn: vi.fn() } });
    await expect(engine.commitTurn({ advancementKey: "k", messages })).rejects.toThrow("not accepted");
  });
  it.each(["2026.8.1", "2026.9.2", "2026.9.3", "2026.12.1"])("routes admitted turns once and leaves standalone afterTurn enabled on %s", async (hostVersion) => {
    const flow = fakeFlow();
    const engine = createMemoryOpenVikingContextEngine({ hostVersion, flow, logger: { warn: vi.fn() } });
    await engine.commitTurn({ advancementKey: "k", messages });
    expect(flow.run).toHaveBeenCalledTimes(hostVersion === "2026.8.1" || hostVersion === "2026.9.2" ? 0 : 1);
    flow.run.mockClear();
    await engine.afterTurn({ messages, prePromptMessageCount: 2 });
    expect(flow.run).toHaveBeenCalledExactlyOnceWith("afterTurn", expect.objectContaining({ messages: messages.slice(2) }));
  });
  it("rejects unknown capture ownership and logs independent-runner failure", async () => {
    const flow = fakeFlow({ capture: { held: 1 } });
    const warn = vi.fn();
    const engine = createMemoryOpenVikingContextEngine({ flow, logger: { warn } });
    await expect(engine.commitTurn({ messages })).rejects.toThrow("cannot select");
    await engine.afterTurn({ messages });
    expect(warn).toHaveBeenCalledOnce();
  });
});

it("reuses context for prompt retries, but not for a different sender", async () => {
  let callback: any;
  const flow = fakeFlow();
  flow.run.mockImplementation(async () => ({ output: { context: "<openviking-context>recall</openviking-context>" }, outcome: {} }));
  registerOpenVikingPromptRecallHook({ on: (_event, cb) => { callback = cb; } }, flow, { recallTimeoutMs: 1000 }, { warn: vi.fn() });
  const input = { currentUserMessageId: "admit", currentUserMessage: "what do I prefer?" };
  const ctx = { sessionId: "s", senderId: "alice" };
  const [first, retry] = await Promise.all([callback(input, ctx), callback(input, ctx)]);
  expect(retry).toEqual(first);
  expect(flow.run).toHaveBeenCalledOnce();
  await callback(input, { ...ctx, senderId: "bob" });
  expect(flow.run).toHaveBeenCalledTimes(2);
});

it("commits at boundaries without recapturing history and ignores compaction session-end", async () => {
  const hooks = new Map<string, any>();
  const flow = fakeFlow();
  registerOpenVikingLifecycleHooks({ on: (event, callback) => { hooks.set(event, callback); } }, flow, { warn: vi.fn() });
  await hooks.get("before_compaction")({ messages }, { sessionId: "s" });
  expect(flow.run).toHaveBeenCalledWith("before_compaction", { messages: [], sessionId: "s" });
  await hooks.get("session_end")({ reason: "compaction" }, { sessionId: "s" });
  expect(flow.run).toHaveBeenCalledOnce();
});

it.each(["sender", "assistant", "none"])("resolves MCP credentials and %s peer policy", (peer_role) => {
  const resolver = createMcpConnectionResolver({ baseUrl: "https://ov.example/", apiKey: "test-key", account: "a", user: "u", sendIdentityHeaders: true, peer_role, peer_prefix: "team", extraHeaders: { "X-Gateway": "configured" } });
  expect(resolver.resolve({})).toBeNull();
  const connection = resolver.resolve({ requesterSenderId: "alice:1" })!;
  expect(connection.url).toBe("https://ov.example/mcp");
  expect(connection.headers).toMatchObject({ Authorization: "Bearer test-key", "X-OpenViking-Account": "a", "X-OpenViking-User": "u", "X-Gateway": "configured" });
  expect(connection.headers["X-OpenViking-Actor-Peer"]).toBe(peer_role === "sender" ? "team_alice_1" : undefined);
});
