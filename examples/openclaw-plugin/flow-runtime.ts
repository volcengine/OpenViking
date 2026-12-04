import host, { actorPeer, sessionId } from "./host.mjs";
import { runStage } from "./shared/flow/index.mjs";
import type { Outcome } from "./shared/flow/host.d.mts";

export type FlowPayload = Record<string, any>;
export type FlowRuntime = ReturnType<typeof createFlowRuntime>;

export function createFlowRuntime(cfg: Record<string, any>, logger: { debug?: (message: string) => void }) {
  const agents = new Map<string, string>();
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
  return {
    prepare,
    async run(event: string, input: FlowPayload) {
      const payload = prepare(input);
      const outcome: Outcome = {};
      const output = await runStage(runtimeHost, event, payload, { cfg, outcome });
      if (event === "session_end") agents.delete(sessionId(payload.sessionId, payload.sessionKey));
      return { output, outcome };
    },
  };
}
