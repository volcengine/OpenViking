import { loadConfig } from "./config.mjs";
import host from "./host.mjs";
import { runStage } from "./shared/flow/index.mjs";
import { resolveEffectivePeerId } from "./shared/workspace-peer.mjs";
import { recallDigest, withRecallLedger } from "./recall-ledger.mjs";
import { bypassedSession, connectionScope, dataDirectory, flowConfig } from "./scope.mjs";
import { captureContext, nativeOwner, nativeOwnerSignal, prepareCapture, flowPayload, finishMigration } from "./capture.mjs";
import { describeConversation, isAuxiliaryRequest, memoryBlock, replayContext } from "./conversation.mjs";
import { buildOvHeaders } from "./shared/ov-http.mjs";
import { isValidPeerId, resolvePromptPeer } from "./project-peer.mjs";
import { runProjectBucketCapture } from "./bucket-capture.mjs";

export { loadConfig };
export function injectContext(body, protocol, memory) {
  const conversation = describeConversation(body, protocol);
  if (!conversation) return;
  const out = replayContext(body, protocol, conversation, { [conversation.anchors[conversation.latest]]: { block: memoryBlock(memory) } });
  return JSON.stringify(out) === JSON.stringify(body) ? undefined : out;
}

// Magpie uses one Bun host. Keep all three stages and response capture in one
// session queue, including the background tail after onRequest returns.
const sessions = new Map();
const writers = new Map();
async function writeInScope(scope, operation) {
  const controller = new AbortController();
  writers.set(scope, controller);
  try { return await operation(controller.signal); }
  finally { if (writers.get(scope) === controller) writers.delete(scope); }
}
export function serializeSession(scope, operation) {
  const next = (sessions.get(scope) || Promise.resolve()).catch(() => {}).then(operation);
  const tail = next.catch(() => {}).finally(() => { if (sessions.get(scope) === tail) sessions.delete(scope); });
  sessions.set(scope, tail);
  return next;
}
export const settleSession = (scope) => sessions.get(scope) || Promise.resolve();

function promptBudget(ctx, startedAt) {
  const configured = ctx.options?.gatewayTimeoutMs;
  const total = Number.isInteger(configured) && configured >= 100 && configured <= 30000 ? configured : 1000;
  return Math.floor(total - (performance.now() - startedAt) - 200);
}
const status = (error) => error.code === "unconfigured" ? "unbound" : ["unauthorized", "invalid"].includes(error.code) ? error.code : "unavailable";

/**
 * Capture-stage flow config. With projectPeerRouting enabled we clear the
 * fallback workspace peer (`workspacePeer: false`, `peerId: undefined`) so the
 * global fallback bucket never gets a default peer stamped onto its messages.
 * The prompt/recall flow config is left untouched.
 */
export function captureFlowConfig(cfg, scope) {
  const base = flowConfig(cfg, scope);
  return cfg.projectPeerRouting?.enabled ? { ...base, workspacePeer: false, peerId: undefined } : base;
}

/** Read one peer's `profile.md` for project-aware recall; never throws. */
export async function fetchProjectProfile(cfg, peerId, { signal, fetchImpl = globalThis.fetch } = {}) {
  if (!isValidPeerId(peerId) || !cfg?.baseUrl) return "";
  try {
    const user = cfg.user || "default";
    const uri = `viking://user/${encodeURIComponent(user)}/peers/${encodeURIComponent(peerId)}/memories/profile.md`;
    const headers = { ...buildOvHeaders(cfg, {}), ...(cfg.authorization ? { Authorization: cfg.authorization } : {}) };
    const url = `${String(cfg.baseUrl).replace(/\/+$/, "")}/api/v1/content/read?uri=${encodeURIComponent(uri)}`;
    const res = await fetchImpl(url, { headers, signal });
    if (!res?.ok) return "";
    const data = await res.json();
    const text = typeof data?.result === "string" ? data.result : data?.result?.content;
    if (typeof text !== "string") return "";
    return text.replace(/<!--\s*MEMORY_FIELDS\s*\{.*?\}\s*-->/gs, "").trim();
  } catch {
    return "";
  }
}

async function recall(body, ctx, cfg, payload, conversation, startedAt) {
  if (cfg.recallPeerScope === "actor" && !resolveEffectivePeerId({ cfg, cwd: host.read("prompt", payload).cwd || "" }).peerId) {
    ctx.report?.("unbound", 0);
    return;
  }
  // Begin the bounded flow before ledger I/O. The ledger remains the authority
  // for replay: a retried/old turn always keeps its original decision.
  const budget = promptBudget(ctx, startedAt);
  const result = conversation.fresh && budget >= 100
    ? await runStage({ ...host, budgets: { prompt: budget } }, "prompt", { ...payload, signal: ctx.signal }, { cfg }) : {};
  ctx.signal?.throwIfAborted();
  let recallContext = result.context || "";
  if (cfg.projectProfileRecall && conversation.fresh && budget >= 100) {
    const remaining = promptBudget(ctx, startedAt) - 30;
    if (remaining >= 100) {
      const latestMessage = conversation.messages?.[conversation.latest];
      const promptText = latestMessage ? JSON.stringify(latestMessage) : "";
      const peerId = resolvePromptPeer(promptText, payload.cwd || "", cfg.projectPeerRouting);
      const timeoutSignal = AbortSignal.timeout(remaining);
      const profile = await fetchProjectProfile(cfg, peerId, {
        signal: ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal,
      });
      if (profile) recallContext = recallContext ? `${recallContext}\n\n${profile}` : profile;
    }
  }
  const decide = (decisions) => {
    const { users, latest, fresh, anchors } = conversation;
    const required = fresh ? users.slice(0, -1) : users;
    if (required.some((index) => !Object.hasOwn(decisions, anchors[index]))) return { outcome: "unbound" };
    const anchor = anchors[latest];
    if (fresh && !Object.hasOwn(decisions, anchor)) {
      const block = recallContext ? memoryBlock(recallContext) : "";
      decisions[anchor] = { block, outcome: block ? "ready" : budget < 100 ? "unavailable" : "empty" };
    }
    const output = replayContext(body, ctx.protocol, conversation, decisions);
    return { body: output, outcome: output ? "ready" : decisions[anchor]?.outcome || "skipped" };
  };
  const model = body.model || ctx.model || "";
  const ledgerScope = ctx.session ? connectionScope(cfg, ctx, model)
    : recallDigest(JSON.stringify([payload.scope, model, cfg.recallPeerScope]));
  const output = await withRecallLedger(dataDirectory(cfg), ledgerScope, ctx.signal, decide);
  ctx.report?.(output.outcome, output.body ? Buffer.byteLength(JSON.stringify(output.body)) - Buffer.byteLength(JSON.stringify(body)) : 0);
  return output.body;
}

export async function recallRequest(body, original, env = process.env, resolvedConfig, startedAt = performance.now()) {
  if (!["local", "magpie-key"].includes(original.origin)) { original.report?.("unbound", 0); return; }
  if (isAuxiliaryRequest(body, original)) { original.report?.("skipped", 0); return; }
  try {
    const cfg = resolvedConfig || await loadConfig(env, original.options || {});
    if (!cfg.enabled || bypassedSession(cfg, original)) { original.report?.("skipped", 0); return; }
    const { ctx, conversation, first } = captureContext(body, original, cfg);
    if (!conversation || bypassedSession(cfg, ctx)) { original.report?.("skipped", 0); return; }
    const payload = flowPayload(body, ctx, cfg, conversation), scoped = flowConfig(cfg, payload.scope);
    original.state ||= {};
    // Record takeover at arrival, before an older write can release the queue.
    // Cleanup waits for that writer to settle; it can still enqueue a failed
    // request after cancellation, so concurrent deletion would race its files.
    if (nativeOwnerSignal(cfg, ctx, body)) writers.get(payload.scope)?.abort();
    if (await nativeOwner(cfg, ctx, body, { cleanup: false })) {
      writers.get(payload.scope)?.abort();
      original.state.nativeOwner = true;
      delete original.state.capture;
      void serializeSession(payload.scope, () => nativeOwner(cfg, ctx, body)).catch(() => {});
      original.report?.("skipped", 0);
      return;
    }
    // The foreground resolves once injection is persisted. Writes continue in
    // this same queue without consuming the host's awaited request deadline.
    return await new Promise((resolve) => {
      const deadline = new AbortController();
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline.signal]) : deadline.signal;
      const queued = { ...ctx, signal };
      let answered = false;
      const finish = (value) => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        resolve(value);
      };
      const aborted = () => { original.report?.("unavailable", 0); finish(); };
      // Bound waiting for earlier writes as well as the flow itself. The
      // remaining 100 ms is kept for the host's own return/serialization work.
      const timer = setTimeout(() => deadline.abort(), Math.max(1, promptBudget(ctx, startedAt) + 100));
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) { aborted(); return; }
      serializeSession(payload.scope, async () => {
        try {
          signal.throwIfAborted();
          if (await nativeOwner(cfg, ctx, body)) { original.state.nativeOwner = true; original.report?.("skipped", 0); finish(); return; }
          const canCapture = await prepareCapture(body, ctx, cfg, conversation, first);
          original.state.capture = canCapture ? { body: structuredClone(body), ctx: { ...ctx, state: undefined, signal: undefined, report: undefined }, scope: payload.scope,
            options: structuredClone(original.options || {}) } : undefined;
          finish(await recall(body, queued, scoped, payload, conversation, startedAt));
          if (signal.aborted || !canCapture || await nativeOwner(cfg, ctx, body)) return;
          const current = resolvedConfig || await loadConfig(env, original.options || {});
          if (!current.enabled || !current.autoCapture || connectionScope(current, ctx) !== payload.scope) return;
          const writeCfg = captureFlowConfig(current, payload.scope);
          const writer = { ...host, budgets: { open: current.captureTimeoutMs || current.timeoutMs, reply: current.captureTimeoutMs || current.timeoutMs } };
          await writeInScope(payload.scope, async (signal) => {
            const writePayload = { ...payload, signal };
            await runStage(writer, "open", writePayload, { cfg: writeCfg });
            if (signal.aborted || await nativeOwner(current, ctx, body)) return;
            if (current.projectPeerRouting?.enabled) {
              await runProjectBucketCapture({ host: writer, stageEvent: "reply", payload: writePayload, cfg: writeCfg });
            } else {
              await runStage(writer, "reply", writePayload, { cfg: writeCfg });
            }
            if (!signal.aborted) await finishMigration(writeCfg, payload.scope);
          });
        } catch (error) { if (!answered) original.report?.(status(error), 0); finish(); }
      }).catch(() => finish());
    });
  } catch (error) { original.report?.(status(error), 0); }
}

export async function captureResponse(reply, ctx, config) {
  const readConfig = typeof config === "function" ? config : () => config;
  const cfg = await readConfig();
  const capture = ctx.state?.capture;
  if (!capture || !ctx.success || !cfg.enabled || !cfg.autoCapture || ctx.state.nativeOwner) return;
  const request = capture.ctx;
  if ((request.derivedSession && !cfg.captureWithoutSession) || bypassedSession(cfg, request)
    || connectionScope(cfg, request) !== capture.scope) return;
  await serializeSession(capture.scope, async () => {
    const cfg = await readConfig();
    if (!cfg.enabled || !cfg.autoCapture || (request.derivedSession && !cfg.captureWithoutSession)
      || bypassedSession(cfg, request) || connectionScope(cfg, request) !== capture.scope) return;
    if (await nativeOwner(cfg, request, capture.body)) return;
    const conversation = describeConversation(capture.body, request.protocol);
    if (!conversation) return;
    const scoped = flowConfig(cfg, capture.scope);
    await writeInScope(capture.scope, async (signal) => {
      const replyCfg = captureFlowConfig(cfg, capture.scope);
      const replyHost = { ...host, budgets: { reply: cfg.captureTimeoutMs || cfg.timeoutMs } };
      const replyPayload = { ...flowPayload(capture.body, request, cfg, conversation), reply, signal };
      if (cfg.projectPeerRouting?.enabled) {
        await runProjectBucketCapture({ host: replyHost, stageEvent: "reply", payload: replyPayload, cfg: replyCfg });
      } else {
        await runStage(replyHost, "reply", replyPayload, { cfg: replyCfg });
      }
      if (!signal.aborted) await finishMigration(scoped, capture.scope);
    });
  });
}
