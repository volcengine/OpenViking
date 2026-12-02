import { estimateContextTokens, remainingContextTokens } from "./shared/context-budget.mjs";

export async function stepMemoryBudget(ctx, agent, messages = [], modelSelection, signal) {
  try {
    const meter = ctx.get?.("tokenMeter") ?? ctx.tokenMeter;
    const llm = ctx.get?.("llm") ?? ctx.llm;
    if (!meter?.measure || !llm?.resolveModelInfo) return undefined;
    const previous = agent.session.requestHeader?.();
    const selection = { ...previous?.config, ...agent.options, ...modelSelection };
    if (!selection?.provider || !selection?.model) return undefined;
    const header = previous ? { ...previous, config: { ...previous.config, ...selection } } : undefined;
    const measured = meter.measure(agent.session, header);
    const info = await llm.resolveModelInfo(selection.provider, selection.model, signal);
    return remainingContextTokens({
      contextWindow: info?.context?.contextWindow,
      usedTokens: measured.totalTokens + estimateContextTokens(messages),
      outputTokens: selection.maxTokens ?? agent.options?.maxTokens ?? previous?.config?.maxTokens ?? info?.defaultMaxTokens,
    });
  } catch {
    return undefined;
  }
}

export function fitPluginMessages(messages, availableTokens) {
  if (availableTokens === undefined) return messages.filter(Boolean);
  let remaining = availableTokens;
  return messages.filter(message => {
    if (!message) return false;
    const cost = estimateContextTokens(message);
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  });
}
