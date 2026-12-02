import { estimateContextTokens, remainingContextTokens } from "./shared/context-budget.mjs"

export async function resolveV2MemoryBudget(ctx, event) {
  try {
    if (!event?.model || !ctx.model?.list) return undefined
    const result = await ctx.model.list()
    const models = result?.data
    if (!Array.isArray(models)) return undefined
    const model = models.find(model => model.providerID === event.model.providerID
      && (model.id === event.model.modelID || model.modelID === event.model.modelID))
    return remainingContextTokens({
      contextWindow: model?.limit?.context,
      inputLimit: model?.limit?.input,
      outputTokens: event.options?.maxTokens ?? model?.limit?.output,
      usedTokens: estimateContextTokens([event.system, event.messages, event.tools]),
    })
  } catch {
    return undefined
  }
}
