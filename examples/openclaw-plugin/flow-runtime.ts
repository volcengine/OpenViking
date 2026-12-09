import host, { actorPeer, sessionId } from "./host.mjs";
import { reportStageUsage, runStage } from "./shared/flow/index.mjs";
import type { Outcome, Output } from "./shared/flow/host.d.mts";
import { toolUsageSources, usageTurnId } from "./shared/usage-tracking.mjs";

export type FlowPayload = Record<string, any>;
export type FlowRuntime = ReturnType<typeof createFlowRuntime>;

export function createFlowRuntime(cfg: Record<string, any>, logger: { debug?: (message: string) => void }) {
  const agents = new Map<string, string>();
  const usageTurns = new Map<string, NonNullable<Output["usage"]>>();
  const patterns = (cfg.bypassSessionPatterns || []).map((pattern: string) => new RegExp(`^${pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^:]*").replace(/\u0000/g, ".*")}$`));
  const runtimeHost = {
    ...host,
    budgets: { before_prompt_build: cfg.recallTimeoutMs },
    observe: (_ctx: unknown, outcome: Outcome) => { if (cfg.debug) logger.debug?.(`openviking: ${JSON.stringify(outcome)}`); },
  };
  function prepare(input: FlowPayload): FlowPayload {
    const payload = { ...input.runtimeContext, ...input };
    const key = sessionId(payload.sessionId, payload.sessionKey);
    if (payload.agentId && key) agents.set(key, payload.agentId);
    payload.agentId ||= agents.get(key);
    payload.peer = actorPeer(payload, cfg);
    if ([payload.sessionId, payload.sessionKey].some((id) => id && patterns.some((pattern: RegExp) => pattern.test(id)))) payload.skip = "bypass";
    return payload;
  }
  function rememberUsageTurn(payload: FlowPayload, usage?: Output["usage"]) {
    if (!cfg.recallTrackUsage) return;
    const key = sessionId(payload.sessionId, payload.sessionKey);
    if (!key) return;
    const turn = usage || {
      sources: [], sessionId: key, stateKey: key, cwd: "", actorPeerId: payload.peer,
      turnId: usageTurnId(key, "turn", payload.currentUserMessageId || payload.currentUserMessage || payload.prompt || payload.runId),
    };
    for (const id of [payload.runId, payload.sessionId, payload.sessionKey]) {
      if (id) usageTurns.set(id, turn);
    }
    while (usageTurns.size > 256) usageTurns.delete(usageTurns.keys().next().value!);
  }
  return {
    prepare,
    rememberUsageTurn,
    reportUsage(usage: Output["usage"], text: string) {
      return reportStageUsage(runtimeHost, cfg, usage, text);
    },
    async reportToolUsage(input: FlowPayload) {
      if (!cfg.recallTrackUsage || input.error || !String(input.toolName || "").startsWith("openviking__")) return;
      const payload = prepare(input);
      if (payload.skip) return;
      const sources = toolUsageSources(payload.toolName, payload.params, payload.result);
      if (!sources.length) return;
      const key = sessionId(payload.sessionId, payload.sessionKey);
      const usage = usageTurns.get(payload.runId) || usageTurns.get(payload.sessionId) || usageTurns.get(payload.sessionKey);
      if (!usage && (!key || !(payload.runId || payload.toolCallId))) return;
      // MCP uses requester peers only; assistant recall peers do not apply to tools.
      const actorPeerId = cfg.peer_role === "sender"
        ? actorPeer({ ...payload, senderId: payload.requester?.senderId || payload.senderId }, cfg) || usage?.actorPeerId || "" : "";
      await reportStageUsage(runtimeHost, cfg, {
        ...(usage || { sessionId: key, stateKey: key, cwd: "", turnId: usageTurnId(key, "turn", payload.runId || payload.toolCallId) }),
        sources, actorPeerId,
      }, sources.map(source => source.text).join("\n"));
    },
    async run(event: string, input: FlowPayload) {
      const payload = prepare(input);
      const outcome: Outcome = {};
      const output = await runStage(runtimeHost, event, payload, { cfg, outcome });
      if (event === "session_end") {
        const key = sessionId(payload.sessionId, payload.sessionKey);
        agents.delete(key);
        for (const [id, usage] of usageTurns) if (usage.sessionId === key) usageTurns.delete(id);
      }
      return { output, outcome };
    },
  };
}
