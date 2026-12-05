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
  withAgentHookLock,
} from "../agent-hook-runtime.mjs";
import { isCaptureEnabled } from "../capture-utils.mjs";
import { isBypassed } from "../session-model.mjs";
import { capture } from "./capture.mjs";
import { appendNote } from "./notes.mjs";
import { deliverPointer } from "./pointer.mjs";
import { promptSubmit } from "./prompt.mjs";
import { sessionStart } from "./start.mjs";
import { eventSessionId, nativeSessionId, toolCall } from "./tool.mjs";

export { toolCall };

/** Stages that write to OpenViking and answer nothing the model reads. */
const WRITE_STAGES = new Set(["turnEnd", "compactSoon", "end", "toolResult"]);

// A pre-tool hook has the host's short timeout: a note that misses the session
// lock is dropped rather than delaying the call it answered.
const NOTE_LOCK_WAIT_MS = 1000;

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
function withRequestBudget(fetchJSON, budgetMs, defaultTimeoutMs = 0) {
  if (!budgetMs) return fetchJSON;
  const deadline = Date.now() + budgetMs;
  return Object.assign((path, init = {}, options = {}) => {
    const remaining = deadline - Date.now();
    // ov-http clamps a request to at least one second, so one started inside
    // the last second would overrun.
    if (remaining < 1000) {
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

const stateKeyOf = (nativeId, child = "") => (
  child ? `${nativeId}__${child.replace(/[^A-Za-z0-9._-]/g, "-")}` : nativeId
);

/**
 * What a pre-tool answer actually ran with, where the host completes a call that
 * its transcript records with the model's own arguments: kept beside the session
 * state under the host's call id, for decode to apply once the turn is captured.
 * Best effort: it never changes the answer; the lock wait is bounded.
 */
async function noteToolInput(host, event, payload, input, givenCfg) {
  const read = host.read(event, payload, { text: transcriptReader(host) }) || {};
  const toolCallId = String(read.toolCallId || "").trim();
  if (!toolCallId) return;
  const cwd = read.cwd || resolveAgentCwd(payload);
  const cfg = givenCfg || loadAgentHookConfig(host.id, cwd, host.config);
  const child = String(read.child || "");
  const nativeId = nativeSessionId(host, event, payload, read);
  if (!isCaptureEnabled(cfg) || cfg.configured === false
    || isBypassed(cfg, { sessionId: nativeId, cwd })
    || Boolean(child && cfg.skipSubagentSessions)) return;
  const done = await withAgentHookLock(host.id, stateKeyOf(nativeId, child), (stateFile) => (
    appendNote(stateFile, { toolCallId, input })
  ), { waitMs: NOTE_LOCK_WAIT_MS });
  if (!done) createAgentLogger(host.id, event, cfg).log("note_lock_timeout", { toolCallId });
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
  if (stage === "toolCall") {
    const output = toolCall(host, payload, event);
    if (output.input) {
      // The answer stands whether or not the note can be stored.
      await noteToolInput(host, event, payload, output.input, given).catch(() => {});
    }
    return output;
  }

  const read = host.read(event, payload, { text: transcriptReader(host) }) || {};
  const cwd = read.cwd || resolveAgentCwd(payload);
  const cfg = given || loadAgentHookConfig(host.id, cwd, host.config);
  const { log, logError } = createAgentLogger(host.id, event, cfg);
  const nativeId = nativeSessionId(host, event, payload, read);
  const child = String(read.child || "");
  // A write would rather be retried than settled by an answer that is not the
  // server's (a proxy's HTML page), and gets the longer of the two timeouts.
  const writes = isWriteStage(stage);
  const agent = makeAgentFetchJSON(cfg, cwd, { requireJsonBody: writes });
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
    stateKey: stateKeyOf(nativeId, child),
    sessionId: eventSessionId(host, read, nativeId),
    budgetMs: host.budgets?.[event] || 0,
    fetchJSON: withRequestBudget(agent.fetchJSON, host.budgets?.[event], writes ? cfg.captureTimeoutMs : cfg.timeoutMs),
    // The peer the actor-peer header already carries, stamped into captured
    // messages because session writes read it from the body only.
    get peerId() { return agent.effectivePeer.peerId; },
    log,
    logError,
    // What the event did, for `host.observe` and an in-process caller.
    outcome,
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
  else if (stage === "compacted") {
    const { pointer } = deliverPointer(ctx, {});
    if (pointer) output = { context: pointer };
  } else output = await capture(ctx);

  if (output.context && host.present) output = { ...output, context: host.present(ctx, output.context) };
  if (host.observe) {
    if (output.context) ctx.outcome.context = output.context;
    await Promise.resolve(host.observe(ctx, ctx.outcome)).catch((error) => logError("observe", error));
  }
  return output;
}
