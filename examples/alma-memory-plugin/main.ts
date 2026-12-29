import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

interface OvConnection {
  baseUrl: string;
  apiKey: string;
  account?: string;
  user?: string;
  peerId?: string;
  extraHeaders?: Record<string, string>;
}

interface OvFindItem {
  uri?: string;
  context_type?: string;
  score?: number;
  abstract?: string;
  overview?: string;
  tags?: string[];
}

interface OvResponse<T = any> {
  ok: boolean;
  status: number;
  result?: T;
  error?: string;
}

const INJECTED_BLOCK_RE = /<openviking-context[\s\S]*?<\/openviking-context>/gi;
const DEFAULT_CONF = "~/.openviking/ovcli.conf";

function expandHome(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  if (s === "~") return homedir();
  if (s.startsWith("~/")) return join(homedir(), s.slice(2));
  return resolvePath(s);
}

function getSetting<T>(context: any, key: string, fallback: T): T {
  try {
    const v = context?.settings?.get?.(key);
    return v === undefined || v === null ? fallback : (v as T);
  } catch {
    return fallback;
  }
}

function loadOvConnection(context: any): OvConnection | null {
  const confPath = expandHome(getSetting<string>(context, "openviking.configPath", DEFAULT_CONF) || DEFAULT_CONF);
  try {
    const raw = readFileSync(confPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.url !== "string" || !parsed.url.trim()) {
      return null;
    }
    const baseUrl = parsed.url.trim().replace(/\/+$/, "");
    const apiKey = typeof parsed.api_key === "string" ? parsed.api_key.trim() : "";
    const account = typeof parsed.account === "string" ? parsed.account.trim() : typeof parsed.account_id === "string" ? parsed.account_id.trim() : "";
    const user = typeof parsed.user === "string" ? parsed.user.trim() : typeof parsed.user_id === "string" ? parsed.user_id.trim() : "";
    const peerId = typeof parsed.actor_peer_id === "string" ? parsed.actor_peer_id.trim() : typeof parsed.peer_id === "string" ? parsed.peer_id.trim() : "";
    const extraHeaders = parsed.extra_headers && typeof parsed.extra_headers === "object" ? parsed.extra_headers : undefined;
    return { baseUrl, apiKey, account, user, peerId, extraHeaders };
  } catch {
    return null;
  }
}

function buildHeaders(conn: OvConnection): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "alma-openviking-memory/0.1.0",
  };
  if (conn.extraHeaders) {
    for (const [k, v] of Object.entries(conn.extraHeaders)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  if (conn.apiKey) headers["Authorization"] = `Bearer ${conn.apiKey}`;
  if (conn.account) headers["X-OpenViking-Account"] = conn.account;
  if (conn.user) headers["X-OpenViking-User"] = conn.user;
  if (conn.peerId) headers["X-OpenViking-Actor-Peer"] = conn.peerId;
  return headers;
}

async function ovRequest<T = any>(
  conn: OvConnection,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<OvResponse<T>> {
  const controller = new AbortController();
  const timeoutMs = Math.max(500, init.timeoutMs ?? 6000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${conn.baseUrl}${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: buildHeaders(conn),
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const msg = json?.error?.message || json?.detail || text.slice(0, 200) || `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: String(msg) };
    }
    if (json && typeof json === "object" && "result" in json) {
      return { ok: true, status: res.status, result: json.result as T };
    }
    return { ok: true, status: res.status, result: json as T };
  } catch (err: any) {
    const msg = err?.name === "AbortError" ? `timeout after ${timeoutMs}ms` : String(err?.message || err);
    return { ok: false, status: 0, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(INJECTED_BLOCK_RE, "").trim();
}

function formatRecallContext(items: OvFindItem[], profileText: string): string {
  const blocks: string[] = [];
  if (profileText) {
    blocks.push(`<user-profile>\n${profileText.slice(0, 2000)}\n</user-profile>`);
  }
  for (const item of items) {
    const uri = item.uri || "";
    const score = typeof item.score === "number" ? item.score.toFixed(2) : "";
    const kind = item.context_type || "memory";
    const body = (item.abstract || item.overview || "").trim().slice(0, 800);
    if (!uri && !body) continue;
    blocks.push(
      `<memory uri="${uri}" type="${kind}"${score ? ` score="${score}"` : ""}>\n${body}\n</memory>`,
    );
  }
  if (blocks.length === 0) return "";
  return [
    `<openviking-context source="alma-openviking-memory">`,
    `Relevant context from OpenViking (user's shared cross-machine memory). Use plugin--openviking-memory--read to inspect full details of any viking:// URI if needed.`,
    ...blocks,
    `</openviking-context>`,
  ].join("\n");
}

function sessionIdForThread(context: any, threadId: string): string {
  const prefix = (getSetting<string>(context, "openviking.sessionPrefix", "alma") || "alma").trim();
  const safeThread = String(threadId || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${prefix}-${safeThread}`;
}

export async function activate(context: any) {
  const logger = context.logger;
  const disposables: Array<{ dispose(): void | Promise<void> }> = [];

  // Per-thread transient state
  const recalledByThread = new Map<string, string>();
  const pendingUserByThread = new Map<string, string>();
  const dirtySessions = new Set<string>();
  const sessionQueues = new Map<string, Promise<void>>();

  let cachedProfile = "";
  let cachedProfileAt = 0;
  let lastActiveThreadId = "";

  function enqueueSession(sessionId: string, fn: () => Promise<void>): Promise<void> {
    const prev = sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(fn)
      .catch((err) => {
        logger?.warn?.(`[openviking-memory] session ${sessionId} task failed: ${String(err?.message || err)}`);
      });
    sessionQueues.set(sessionId, next);
    return next;
  }

  async function fetchProfile(conn: OvConnection, timeoutMs: number): Promise<string> {
    const now = Date.now();
    if (cachedProfile && now - cachedProfileAt < 10 * 60 * 1000) {
      return cachedProfile;
    }
    const st = await ovRequest<{ user?: string }>(conn, "/api/v1/system/status", { timeoutMs: Math.min(timeoutMs, 2000) });
    const user = st.ok ? st.result?.user : conn.user;
    if (!user) return cachedProfile;
    const uri = `viking://user/${user}/memories/profile.md`;
    const readRes = await ovRequest<string>(conn, `/api/v1/content/read?uri=${encodeURIComponent(uri)}`, {
      timeoutMs: Math.min(timeoutMs, 2000),
    });
    if (readRes.ok && typeof readRes.result === "string" && readRes.result.trim()) {
      cachedProfile = readRes.result.trim();
      cachedProfileAt = now;
    }
    return cachedProfile;
  }

  async function pushMessages(conn: OvConnection, sessionId: string, messages: Array<{ role: string; content: string }>) {
    if (messages.length === 0) return;
    const encoded = encodeURIComponent(sessionId);
    const batch = await ovRequest(conn, `/api/v1/sessions/${encoded}/messages/batch`, {
      method: "POST",
      body: { messages },
      timeoutMs: 8000,
    });
    if (batch.ok) {
      dirtySessions.add(sessionId);
      return;
    }
    if (batch.status === 404 || batch.status === 405) {
      let anyOk = false;
      for (const msg of messages) {
        const one = await ovRequest(conn, `/api/v1/sessions/${encoded}/messages`, {
          method: "POST",
          body: msg,
          timeoutMs: 8000,
        });
        if (one.ok) anyOk = true;
      }
      if (anyOk) dirtySessions.add(sessionId);
    } else {
      logger?.warn?.(`[openviking-memory] capture failed (${batch.status}): ${batch.error}`);
    }
  }

  async function commitSessionIfDirty(sessionId: string) {
    if (!dirtySessions.has(sessionId) && !sessionQueues.has(sessionId)) return;
    if (!getSetting<boolean>(context, "openviking.autoCommit", true)) return;
    const conn = loadOvConnection(context);
    if (!conn) return;
    await enqueueSession(sessionId, async () => {
      if (!dirtySessions.has(sessionId)) return;
      const encoded = encodeURIComponent(sessionId);
      const res = await ovRequest(conn, `/api/v1/sessions/${encoded}/commit`, {
        method: "POST",
        body: {},
        timeoutMs: 10000,
      });
      if (res.ok) {
        dirtySessions.delete(sessionId);
        logger?.info?.(`[openviking-memory] committed session ${sessionId}`);
      } else {
        logger?.warn?.(`[openviking-memory] commit ${sessionId} failed (${res.status}): ${res.error}`);
      }
    });
  }

  // 1. Hook: chat.message.willSend -> recall relevant memories before model call
  disposables.push(
    context.events.on("chat.message.willSend", async (input: any) => {
      const threadId = String(input?.threadId || "");
      const query = sanitizeText(input?.content);
      if (!threadId || !query) return;

      lastActiveThreadId = threadId;
      pendingUserByThread.set(threadId, query);

      if (!getSetting<boolean>(context, "openviking.autoRecall", true)) {
        recalledByThread.delete(threadId);
        return;
      }

      const conn = loadOvConnection(context);
      if (!conn) return;

      const limit = Math.max(1, Math.min(20, Number(getSetting<number>(context, "openviking.recallLimit", 6))));
      const minScore = Math.max(0, Math.min(1, Number(getSetting<number>(context, "openviking.minScore", 0.35))));
      const timeoutMs = Math.max(500, Math.min(15000, Number(getSetting<number>(context, "openviking.recallTimeoutMs", 3000))));

      try {
        const [findRes, profileText] = await Promise.all([
          ovRequest<{ memories?: OvFindItem[]; resources?: OvFindItem[] }>(conn, "/api/v1/search/find", {
            method: "POST",
            body: { query, limit },
            timeoutMs,
          }),
          fetchProfile(conn, timeoutMs).catch(() => ""),
        ]);

        const combined: OvFindItem[] = [];
        if (findRes.ok && findRes.result) {
          for (const m of findRes.result.memories ?? []) combined.push(m);
          for (const r of findRes.result.resources ?? []) combined.push(r);
        }

        const filtered = combined
          .filter((item) => typeof item.score !== "number" || item.score >= minScore)
          .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
          .slice(0, limit);

        const block = formatRecallContext(filtered, profileText);
        if (block) {
          recalledByThread.set(threadId, block);
        } else {
          recalledByThread.delete(threadId);
        }
      } catch (err: any) {
        logger?.warn?.(`[openviking-memory] recall error: ${String(err?.message || err)}`);
      }
    }),
  );

  // 2. Hook: chat.system.transform -> inject recalled memories into system prompt
  disposables.push(
    context.events.on("chat.system.transform", (input: any, output: any) => {
      if (!getSetting<boolean>(context, "openviking.autoRecall", true)) return;
      const threadId = String(input?.threadId || "");
      const block = recalledByThread.get(threadId);
      if (!block) return;
      const base = typeof input?.systemPrompt === "string" ? input.systemPrompt : "";
      output.systemPrompt = base ? `${base}\n\n${block}` : block;
    }),
  );

  // 3. Hook: chat.message.didReceive -> asynchronously capture completed turn
  disposables.push(
    context.events.on("chat.message.didReceive", (input: any) => {
      if (!getSetting<boolean>(context, "openviking.autoCapture", true)) return;
      const threadId = String(input?.threadId || "");
      const assistantText = sanitizeText(input?.response?.content);
      const userText = pendingUserByThread.get(threadId) || "";
      pendingUserByThread.delete(threadId);

      if (!threadId || !userText || !assistantText) return;
      const conn = loadOvConnection(context);
      if (!conn) return;

      const sid = sessionIdForThread(context, threadId);
      void enqueueSession(sid, async () => {
        await pushMessages(conn, sid, [
          { role: "user", content: userText },
          { role: "assistant", content: assistantText },
        ]);
      });
    }),
  );

  // 4. Hook: thread.activated -> commit previously active session on switch
  disposables.push(
    context.events.on("thread.activated", (input: any) => {
      const nextId = String(input?.threadId || input?.id || "");
      if (lastActiveThreadId && lastActiveThreadId !== nextId) {
        const prevSid = sessionIdForThread(context, lastActiveThreadId);
        void commitSessionIfDirty(prevSid);
      }
      if (nextId) lastActiveThreadId = nextId;
    }),
  );

  // 5. Hook: app.willQuit -> flush all dirty sessions before exit
  disposables.push(
    context.events.on("app.willQuit", async () => {
      await Promise.allSettled(Array.from(sessionQueues.values()));
      const targets = Array.from(dirtySessions);
      await Promise.allSettled(targets.map((sid) => commitSessionIfDirty(sid)));
    }),
  );

  // 6. Tools: search, read, remember, status
  disposables.push(
    context.tools.register("search", {
      description: "Semantic search across OpenViking shared memories, resources, and skills.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query text" },
          limit: { type: "number", description: "Maximum number of results (default 6)" },
        },
        required: ["query"],
      },
      execute: async (params: { query: string; limit?: number }) => {
        const conn = loadOvConnection(context);
        if (!conn) return { ok: false, error: "OpenViking config not found (~/.openviking/ovcli.conf)" };
        const limit = Math.max(1, Math.min(20, Number(params?.limit || 6)));
        const res = await ovRequest(conn, "/api/v1/search/find", {
          method: "POST",
          body: { query: String(params?.query || ""), limit },
          timeoutMs: 8000,
        });
        if (!res.ok) return { ok: false, status: res.status, error: res.error };
        return { ok: true, result: res.result };
      },
    }),
  );

  disposables.push(
    context.tools.register("read", {
      description: "Read the full content of a viking:// URI from OpenViking.",
      parameters: {
        type: "object",
        properties: {
          uri: { type: "string", description: "Exact viking:// URI to read" },
        },
        required: ["uri"],
      },
      execute: async (params: { uri: string }) => {
        const conn = loadOvConnection(context);
        if (!conn) return { ok: false, error: "OpenViking config not found (~/.openviking/ovcli.conf)" };
        const uri = String(params?.uri || "").trim();
        if (!uri.startsWith("viking://")) return { ok: false, error: "URI must start with viking://" };
        const res = await ovRequest<string>(conn, `/api/v1/content/read?uri=${encodeURIComponent(uri)}`, {
          timeoutMs: 8000,
        });
        if (!res.ok) return { ok: false, status: res.status, error: res.error };
        return { ok: true, uri, content: res.result };
      },
    }),
  );

  disposables.push(
    context.tools.register("remember", {
      description: "Persist an important fact, preference, or decision into OpenViking memory immediately.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "Fact, preference, or decision to remember" },
        },
        required: ["content"],
      },
      execute: async (params: { content: string }) => {
        const conn = loadOvConnection(context);
        if (!conn) return { ok: false, error: "OpenViking config not found (~/.openviking/ovcli.conf)" };
        const content = String(params?.content || "").trim();
        if (!content) return { ok: false, error: "content is required" };
        const sid = sessionIdForThread(context, lastActiveThreadId || `manual-${Date.now()}`);
        await pushMessages(conn, sid, [{ role: "user", content: `Please remember: ${content}` }]);
        const commitRes = await ovRequest(conn, `/api/v1/sessions/${encodeURIComponent(sid)}/commit`, {
          method: "POST",
          body: {},
          timeoutMs: 10000,
        });
        if (commitRes.ok) dirtySessions.delete(sid);
        return {
          ok: commitRes.ok,
          sessionId: sid,
          committed: commitRes.ok,
          error: commitRes.ok ? undefined : commitRes.error,
        };
      },
    }),
  );

  async function checkStatus() {
    const conn = loadOvConnection(context);
    if (!conn) {
      return {
        ok: false,
        configured: false,
        configPath: expandHome(getSetting<string>(context, "openviking.configPath", DEFAULT_CONF) || DEFAULT_CONF),
        error: "OpenViking config missing or invalid",
      };
    }
    const res = await ovRequest<{ initialized?: boolean; user?: string }>(conn, "/api/v1/system/status", {
      timeoutMs: 5000,
    });
    return {
      ok: res.ok,
      configured: true,
      url: conn.baseUrl,
      user: res.result?.user ?? conn.user ?? null,
      initialized: res.result?.initialized ?? false,
      autoRecall: getSetting<boolean>(context, "openviking.autoRecall", true),
      autoCapture: getSetting<boolean>(context, "openviking.autoCapture", true),
      autoCommit: getSetting<boolean>(context, "openviking.autoCommit", true),
      pendingSessions: dirtySessions.size,
      error: res.ok ? undefined : res.error,
    };
  }

  disposables.push(
    context.tools.register("status", {
      description: "Check OpenViking server connectivity, user space, and plugin status.",
      parameters: { type: "object", properties: {} },
      execute: async () => checkStatus(),
    }),
  );

  // 7. Command: openviking-memory.status
  disposables.push(
    context.commands.register("status", {
      title: "Check OpenViking Connection",
      description: "Verify connectivity to OpenViking server",
      handler: async () => {
        const st = await checkStatus();
        if (st.ok) {
          context.ui?.showNotification?.(`OpenViking connected (user: ${st.user || "unknown"})`, { type: "success" });
        } else {
          context.ui?.showNotification?.(`OpenViking error: ${st.error || "unreachable"}`, { type: "error" });
        }
        return st;
      },
    }),
  );

  logger?.info?.("[openviking-memory] activated");

  return {
    async dispose() {
      await Promise.allSettled(Array.from(sessionQueues.values()));
      const targets = Array.from(dirtySessions);
      await Promise.allSettled(targets.map((sid) => commitSessionIfDirty(sid)));
      for (const d of disposables) {
        try {
          await d.dispose();
        } catch {}
      }
      recalledByThread.clear();
      pendingUserByThread.clear();
      dirtySessions.clear();
      sessionQueues.clear();
    },
  };
}
