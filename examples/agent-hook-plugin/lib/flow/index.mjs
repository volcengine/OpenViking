/**
 * The one flow every hook-script host runs. A host module says what its events
 * mean and how its payloads, transcript and answers are shaped (host.d.mts);
 * what happens at each stage is decided here and nowhere else.
 */

import { readFileSync } from "node:fs";

import {
  createAgentLogger,
  loadAgentHookConfig,
  makeAgentFetchJSON,
  resolveAgentCwd,
  readHookState,
  writeHookState,
  withAgentHookLock,
} from "../agent-hook-runtime.mjs";
import { deliveredUris, reportUsage, toolUsageSources, usageTurnId } from "../usage-tracking.mjs";
import { isCaptureEnabled } from "../capture-utils.mjs";
import { isBypassed } from "../session-model.mjs";
import { capture } from "./capture.mjs";
import { promptSubmit } from "./prompt.mjs";
import { sessionCompacted, sessionStart } from "./start.mjs";
import { eventSessionId, nativeSessionId, toolCall } from "./tool.mjs";

export { toolCall };

/** In-process hosts call this only after their last budget/cancellation gate. */
export async function reportStageUsage(host, cfg, usage, text) {
  if (!cfg.recallTrackUsage || !usage) return;
  const uris = deliveredUris(text, usage.sources);
  if (!uris.length) return;
  const { fetchJSON, effectivePeer } = makeAgentFetchJSON(cfg, usage.cwd, {
    ...(usage.actorPeerId !== undefined ? { getActorPeerId: () => usage.actorPeerId } : {}),
  });
  const { log, logError } = createAgentLogger(host.id, "usage", cfg);
  await withAgentHookLock(host.id, usage.stateKey, async () => {
    const state = await readHookState(host.id, usage.stateKey, cfg);
    await reportUsage(fetchJSON, cfg, {
      uris, turnId: usage.turnId, state, actorPeerId: usage.actorPeerId ?? effectivePeer.peerId, log,
      retainedTurns: usage.retainedTurns,
      saveState: value => writeHookState(host.id, usage.stateKey, value, cfg),
    });
  }, { hookStateDir: cfg.hookStateDir }).catch(error => logError("usage", error));
}

/** Stages that write to OpenViking and answer nothing the model reads. */
const WRITE_STAGES = new Set(["turnEnd", "compactSoon", "end", "toolResult"]);

export const stageOf = (host, event) => host.events[event] || "";
export const isWriteStage = (stage) => WRITE_STAGES.has(stage);

/**
 * Whether a write-stage hook may answer its host first and do the work in a
 * detached process. `cfg` is the config as this process's directory resolves
 * it: the decision is taken before stdin is read, while a worker can still be
 * handed the payload.
 */
export function mayDetach(host, event, cfg) {
  if (!isWriteStage(stageOf(host, event)) || !isCaptureEnabled(cfg)) return false;
  // An event the host gives too little time detaches whatever writePathAsync says.
  if (host.detachEvents?.includes(event)) return "always";
  return Boolean(host.canDetach) && !host.syncEvents?.includes(event);
}

/** One deadline for every request an event sends, so their timeouts cannot add up past the host's. */
function withRequestBudget(fetchJSON, budgetMs, defaultTimeoutMs = 0, minRequestMs = 1000, signal) {
  if (!budgetMs && !signal) return fetchJSON;
  const deadline = budgetMs ? Date.now() + budgetMs : 0;
  return Object.assign((path, init = {}, options = {}) => {
    if (signal) options = { ...options, signal };
    if (!budgetMs) return fetchJSON(path, init, options);
    const remaining = deadline - Date.now();
    // The transport uses the same floor: do not start a request that would overrun.
    if (remaining < minRequestMs) {
      return Promise.resolve({
        ok: false,
        status: 0,
        result: null,
        error: { name: "AbortError", aborted: true, message: "hook request budget exhausted" },
      });
    }
    const requested = Number(options.timeoutMs) || Number(defaultTimeoutMs) || remaining;
    return fetchJSON(path, init, { ...options, timeoutMs: Math.min(requested, remaining) });
  }, { origin: fetchJSON.origin });
}

function transcriptReader(host) {
  return (ref) => {
    try {
      const path = host.locate ? host.locate(ref) : ref;
      return path ? readFileSync(path, "utf8") : null;
    } catch {
      return null;
    }
  };
}

/**
 * Run one host event and return what to answer: `{ context }` for the model,
 * `{ deny }`, `{ notice }` or `{ input }` for a tool call, or `{}`. The caller
 * hands it to `host.emit`. A host that lives in its harness's process passes
 * the config it resolved as `cfg`, and an `outcome` object when it wants to
 * know what the event did; a hook process leaves the config to be loaded for
 * the event's directory.
 */
export async function runStage(host, event, payload = {}, { detached = false, cfg: given, outcome = {} } = {}) {
  const stage = stageOf(host, event);
  if (!stage) return {};
  if (stage === "toolCall") return toolCall(host, payload, event);

  const read = host.read(event, payload, { text: transcriptReader(host) }) || {};
  const cwd = read.cwd === null ? "" : read.cwd || resolveAgentCwd(payload);
  const cfg = given || loadAgentHookConfig(host.id, read.cwd === null ? null : cwd, host.config);
  const { log, logError } = createAgentLogger(host.id, event, cfg);
  const nativeId = nativeSessionId(host, event, payload, read);
  const child = String(read.child || "");
  // A write would rather be retried than settled by an answer that is not the
  // server's (a proxy's HTML page), and gets the longer of the two timeouts.
  const writes = isWriteStage(stage);
  const counterpart = host.facts?.peer === "counterpart";
  const peer = counterpart ? { peerId: String(read.peer || ""), legacyPeerId: "" } : undefined;
  const agent = makeAgentFetchJSON(cfg, cwd, {
    requireJsonBody: writes,
    minTimeoutMs: host.minRequestMs,
    ...(counterpart ? { getActorPeerId: () => peer.peerId } : {}),
  });
  const ctx = {
    host,
    event,
    stage,
    read,
    payload,
    cfg,
    cwd,
    detached,
    inProcess: Boolean(given),
    nativeSessionId: nativeId,
    // A child session has state, a lock and an OpenViking session of its own.
    stateKey: child ? `${nativeId}__${child.replace(/[^A-Za-z0-9._-]/g, "-")}` : nativeId,
    sessionId: eventSessionId(host, read, nativeId),
    budgetMs: host.budgets?.[event] || 0,
    fetchJSON: withRequestBudget(agent.fetchJSON, host.budgets?.[event], writes ? cfg.captureTimeoutMs : cfg.timeoutMs, host.minRequestMs, read.signal),
    // The peer the actor-peer header already carries, stamped into captured
    // messages because session writes read it from the body only.
    get peerId() { return counterpart ? "" : agent.effectivePeer.peerId; },
    peer,
    log,
    logError,
    // What the event did, for `host.observe` and an in-process caller.
    outcome,
    ...(cfg.recallTrackUsage ? { usageSources: [] } : {}),
  };
  const skip = read.skip
    || (cfg.enabled === false && "disabled")
    || (cfg.configured === false && "unconfigured")
    || (isBypassed(cfg, { sessionId: nativeId, cwd }) && "bypass")
    || (child && cfg.skipSubagentSessions && "subagent");
  let output = {};
  if (skip) {
    log("skip", { reason: skip });
    ctx.outcome.skip = skip;
  } else if (stage === "start") output = await sessionStart(ctx);
  else if (stage === "prompt") output = await promptSubmit(ctx);
  else if (stage === "compacted") output = await sessionCompacted(ctx);
  else output = await capture(ctx);

  if (output.context && host.present) output = { ...output, context: host.present(ctx, output.context) };
  if (!skip && cfg.recallTrackUsage) {
    let finalText = output.context || "";
    if (stage === "toolResult") {
      const tool = read.tool || payload;
      const name = tool.name || tool.tool_name || tool.toolName || payload.tool_name || "";
      const args = tool.input || tool.tool_input || payload.tool_input || {};
      const result = tool.output || tool.tool_output || tool.tool_response || payload.tool_response || payload.tool_result;
      // The MCP proxy owns its tool results. This hook handles host-native tools only.
      if (!String(name).includes("mcp") && !String(name).startsWith("ov_")) {
        const sources = toolUsageSources(name, args, result);
        ctx.usageSources.push(...sources);
        finalText += sources.map(source => source.text).join("\n");
      }
    }
    if (ctx.usageSources.length) {
      const state = await readHookState(host.id, ctx.stateKey, cfg).catch(() => ({}));
      const turn = read.turnId || read.eventId || state.promptEventId || state.promptAt || read.prompt || event;
      const usage = { sources: ctx.usageSources, sessionId: ctx.sessionId, stateKey: ctx.stateKey, cwd,
        ...(counterpart ? { actorPeerId: peer.peerId } : {}),
        turnId: usageTurnId(ctx.sessionId, stage === "start" ? "start" : "turn", turn) };
      if (given && output.context) output.usage = usage;
      else await reportStageUsage(host, cfg, usage, finalText);
    }
  }
  if (host.observe) {
    if (output.context) ctx.outcome.context = output.context;
    await Promise.resolve(host.observe(ctx, ctx.outcome)).catch((error) => logError("observe", error));
  }
  return output;
}
