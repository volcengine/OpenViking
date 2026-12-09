import { decode } from "./decode.mjs";
import { readHookState } from "./shared/agent-hook-runtime.mjs";
import { reportStageUsage } from "./shared/flow/index.mjs";
import { isBypassed } from "./shared/session-model.mjs";
import { toolUsageSources, usageTurnId } from "./shared/usage-tracking.mjs";

const writes = new Set(["turnEnd", "compactSoon", "end"]);

export default {
  id: "hermes",
  sessionPrefix: "",
  events: { start: "start", prompt: "prompt", turnEnd: "turnEnd", usage: "toolResult", compactSoon: "compactSoon", end: "end" },
  budgets: { start: 6000, prompt: 6000, turnEnd: 6000, usage: 6000, compactSoon: 6000, end: 6000 },
  facts: {
    peer: "counterpart", profileAt: "firstPrompt", transcript: false,
    compactionDropsProfile: true, compactionDropsTranscript: true,
    historySession: "explicit", historyTool: "mcp__openviking__session_history",
  },
  read(event, payload) {
    return {
      sessionId: payload.session_id || "", session: payload.session_id || "",
      cwd: null,
      peer: payload.recall_scope === "peer" ? payload.sender || "" : "",
      turnId: payload.turn_id || "",
      prompt: payload.query || "", resumed: payload.resumed || "",
      skip: writes.has(event) && ["cron", "subagent", "flush"].includes(payload.agent_context)
        ? payload.agent_context : "",
    };
  },
  decode,
  async observe(ctx, outcome) {
    if (!ctx.cfg.recallTrackUsage || !["turnEnd", "usage"].includes(ctx.event)) return;
    if (ctx.cfg.enabled === false || ctx.cfg.configured === false
      || isBypassed(ctx.cfg, { sessionId: ctx.nativeSessionId, cwd: ctx.cwd })) return;
    if (outcome.skip && !["cron", "subagent", "flush"].includes(outcome.skip)) return;
    const calls = new Map(), sources = [];
    for (const message of ctx.payload.messages || []) {
      if (message?.role === "assistant") for (const call of message.tool_calls || []) {
        if (typeof call.id === "string" && call.id.trim()
          && String(call.function?.name || "").startsWith("mcp__openviking__")) calls.set(call.id, call.function);
      }
      if (message?.role !== "tool" || message.is_error || message.success === false) continue;
      const call = calls.get(message.tool_call_id);
      if (!call) continue;
      let args;
      try { args = JSON.parse(call.arguments || "{}"); } catch { continue; }
      if (!args || typeof args !== "object" || Array.isArray(args)) continue;
      sources.push(...toolUsageSources(call.name, args, message));
    }
    if (!sources.length) return;
    const state = await readHookState(ctx.host.id, ctx.stateKey, ctx.cfg).catch(() => ({}));
    const turn = ctx.read.turnId || state.promptEventId || state.promptAt || ctx.read.prompt || ctx.event;
    await reportStageUsage(ctx.host, ctx.cfg, {
      sources, sessionId: ctx.sessionId, stateKey: ctx.stateKey, cwd: ctx.cwd,
      actorPeerId: ctx.peer.peerId, turnId: usageTurnId(ctx.sessionId, "turn", turn),
    }, sources.map(source => source.text).join("\n"));
  },
  emit(_event, output) { return output.context || ""; },
};
