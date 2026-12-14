import { decode } from "./decode.mjs";

const writes = new Set(["turnEnd", "compactSoon", "end"]);
const selfOnlyPolicy = { self: { enabled: true }, peer: { enabled: false } };

function withSelfOnlySessionWrites(fetchJSON, payload, log) {
  const namespace = payload.self_only_session_namespace;
  if (!namespace) return fetchJSON;
  const idPrefix = `hermes-self-${namespace}.`;
  return Object.assign(async (path, init, options) => {
    const sessionWrite = /^(\/api\/v1\/sessions\/([^/]+))\/(messages(?:\/batch)?|commit|config)$/.exec(path);
    if (!sessionWrite || !["POST", "PATCH"].includes(init?.method)) {
      return fetchJSON(path, init, options);
    }
    const [, sessionPath, id, operation] = sessionWrite;
    if (!id.startsWith(idPrefix)) {
      return { ok: false, status: 403, error: { message: "Session is outside the profile namespace" } };
    }
    let session = await fetchJSON(sessionPath, {}, options);
    if (!session.ok && session.status === 404 && operation.startsWith("messages")) {
      const created = await fetchJSON("/api/v1/sessions", {
        method: "POST",
        body: JSON.stringify({ session_id: id, memory_policy: selfOnlyPolicy }),
      }, options);
      if (!created.ok && created.error?.code !== "ALREADY_EXISTS") return created;
      session = await fetchJSON(sessionPath, {}, options);
    }
    if (!session.ok) return session;
    const policy = session.result?.memory_policy;
    if (policy?.self?.enabled !== true || policy?.peer?.enabled !== false) {
      log("session_policy_conflict", { sessionId: id });
      process.stderr.write("openviking:self-only-policy-conflict\n");
      return {
        ok: false,
        status: 409,
        error: { message: "Session memory policy is different", details: { retryable: true } },
      };
    }
    return fetchJSON(path, init, options);
  }, { origin: fetchJSON.origin });
}

export default {
  id: "hermes",
  sessionPrefix: "",
  events: { start: "start", prompt: "prompt", turnEnd: "turnEnd", compactSoon: "compactSoon", end: "end" },
  budgets: { start: 6000, prompt: 6000, turnEnd: 6000, compactSoon: 6000, end: 6000 },
  facts: {
    peer: "counterpart", profileAt: "firstPrompt", transcript: false,
    compactionDropsProfile: true, compactionDropsTranscript: true,
    historySession: "explicit", historyTool: "mcp__openviking__session_history",
  },
  read(event, payload) {
    const sessionId = payload.session_id || "";
    const namespace = payload.self_only_session_namespace;
    // Lowercase hex keeps distinct IDs on case-insensitive stores.
    const encoded = namespace && Buffer.from(sessionId, "utf8").toString("hex");
    const session = namespace ? `hermes-self-${namespace}.${encoded}` : sessionId;
    // Leave room for the suffixes used by the shared flow's state files.
    const invalidSession = namespace && (!encoded || session.length > 200);
    return {
      sessionId: session, session,
      cwd: null,
      peer: payload.recall_scope === "peer" ? payload.sender || "" : "",
      prompt: payload.query || "", resumed: payload.resumed || "",
      skip: (invalidSession && "invalid_self_only_session")
        || (writes.has(event) && ["cron", "subagent", "flush"].includes(payload.agent_context)
          ? payload.agent_context : ""),
    };
  },
  wrapFetch: withSelfOnlySessionWrites,
  decode,
  emit(_event, output) { return output.context || ""; },
};
