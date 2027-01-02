import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activate } from "./main.ts";

const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockContext(configPath: string, overrides: Record<string, any> = {}) {
  const events = new Map<string, Function[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const notifications: Array<{ msg: string; opts?: any }> = [];
  const settingsMap: Record<string, any> = {
    "openviking.configPath": configPath,
    "openviking.autoRecall": true,
    "openviking.autoCapture": true,
    "openviking.autoCommit": true,
    "openviking.recallLimit": 6,
    "openviking.minScore": 0.35,
    "openviking.recallTimeoutMs": 2000,
    "openviking.sessionPrefix": "alma",
    ...overrides,
  };

  const context = {
    id: "openviking-memory",
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings: {
      get(key: string) {
        return settingsMap[key];
      },
    },
    events: {
      on(name: string, fn: Function) {
        const list = events.get(name) ?? [];
        list.push(fn);
        events.set(name, list);
        return {
          dispose() {
            const arr = events.get(name) ?? [];
            const idx = arr.indexOf(fn);
            if (idx >= 0) arr.splice(idx, 1);
          },
        };
      },
    },
    tools: {
      register(id: string, def: any) {
        tools.set(id, def);
        return { dispose() { tools.delete(id); } };
      },
    },
    commands: {
      register(id: string, def: any) {
        commands.set(id, def);
        return { dispose() { commands.delete(id); } };
      },
    },
    ui: {
      showNotification(msg: string, opts?: any) {
        notifications.push({ msg, opts });
      },
    },
  };

  return {
    context,
    tools,
    commands,
    notifications,
    async emit(name: string, input: any, output: any = {}) {
      for (const fn of events.get(name) ?? []) {
        await fn(input, output);
      }
      return output;
    },
  };
}

function makeTempConfig(obj: Record<string, any>): string {
  const dir = mkdtempSync(join(tmpdir(), "ov-alma-test-"));
  tempDirs.push(dir);
  const path = join(dir, "ovcli.conf");
  writeFileSync(path, JSON.stringify(obj), "utf8");
  return path;
}

describe("openviking-memory Alma plugin", () => {
  test("recalls memories on willSend and injects into systemPrompt", async () => {
    const conf = makeTempConfig({ url: "http://127.0.0.1:1933", api_key: "test-key" });
    const calls: string[] = [];

    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith("/api/v1/system/status")) {
        return new Response(JSON.stringify({ status: "ok", result: { initialized: true, user: "alice" } }), { status: 200 });
      }
      if (u.includes("/api/v1/content/read")) {
        return new Response(JSON.stringify({ status: "ok", result: "# alice\nPrefers concise answers." }), { status: 200 });
      }
      if (u.endsWith("/api/v1/search/find")) {
        return new Response(
          JSON.stringify({
            status: "ok",
            result: {
              memories: [
                { uri: "viking://user/alice/memories/pref.md", context_type: "memory", score: 0.82, abstract: "Uses Bun and TypeScript" },
                { uri: "viking://user/alice/memories/low.md", context_type: "memory", score: 0.12, abstract: "Should be filtered out" },
              ],
              resources: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as any;

    const harness = createMockContext(conf);
    const plugin = await activate(harness.context);

    await harness.emit("chat.message.willSend", { threadId: "t1", content: "What stack do I use?" });
    const out = await harness.emit("chat.system.transform", { threadId: "t1", systemPrompt: "Base prompt" }, {});

    expect(out.systemPrompt).toContain("Base prompt");
    expect(out.systemPrompt).toContain("<openviking-context");
    expect(out.systemPrompt).toContain("Uses Bun and TypeScript");
    expect(out.systemPrompt).not.toContain("Should be filtered out");
    expect(out.systemPrompt).toContain("Prefers concise answers.");
    expect(calls.some((u) => u.endsWith("/api/v1/search/find"))).toBe(true);

    await plugin.dispose();
  });

  test("captures turn on didReceive and commits on thread switch (with batch fallback)", async () => {
    const conf = makeTempConfig({ url: "http://127.0.0.1:1933", api_key: "test-key" });
    const requests: Array<{ url: string; method: string; body?: any }> = [];

    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url: u, method, body });

      if (u.endsWith("/messages/batch")) {
        return new Response("not found", { status: 404 });
      }
      if (u.endsWith("/messages") || u.endsWith("/commit")) {
        return new Response(JSON.stringify({ status: "ok", result: { ok: true } }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "ok", result: {} }), { status: 200 });
    }) as any;

    const harness = createMockContext(conf, { "openviking.autoRecall": false });
    const plugin = await activate(harness.context);

    await harness.emit("chat.message.willSend", { threadId: "t2", content: "Remember I use Fish shell" });
    await harness.emit("chat.message.didReceive", {
      threadId: "t2",
      response: { content: "Got it, noted Fish shell." },
    });

    // Switch thread to trigger commit
    await harness.emit("thread.activated", { threadId: "t3" });
    await plugin.dispose();

    const msgPosts = requests.filter((r) => r.url.endsWith("/api/v1/sessions/alma-t2/messages"));
    const commits = requests.filter((r) => r.url.endsWith("/api/v1/sessions/alma-t2/commit"));
    expect(msgPosts.length).toBe(2);
    expect(msgPosts[0].body).toEqual({ role: "user", content: "Remember I use Fish shell" });
    expect(msgPosts[1].body).toEqual({ role: "assistant", content: "Got it, noted Fish shell." });
    expect(commits.length).toBe(1);
  });

  test("registers search, read, remember, status tools and status command", async () => {
    const conf = makeTempConfig({ url: "http://127.0.0.1:1933", api_key: "test-key" });
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/api/v1/system/status")) {
        return new Response(JSON.stringify({ status: "ok", result: { initialized: true, user: "alice" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "ok", result: {} }), { status: 200 });
    }) as any;

    const harness = createMockContext(conf);
    const plugin = await activate(harness.context);

    expect(Array.from(harness.tools.keys()).sort()).toEqual(["read", "remember", "search", "status"]);
    expect(harness.commands.has("status")).toBe(true);

    const status = await harness.commands.get("status").handler();
    expect(status.ok).toBe(true);
    expect(status.user).toBe("alice");

    await plugin.dispose();
    expect(harness.tools.size).toBe(0);
    expect(harness.commands.size).toBe(0);
  });
});
