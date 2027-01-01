import type { FlowPayload, FlowRuntime } from "../flow-runtime.js";

export type HookApi = {
  on: (event: string, handler: (event: any, ctx?: FlowPayload) => unknown, options?: { timeoutMs?: number }) => void;
};

export function promptRecallHookGranted(hostConfig: unknown, pluginId: string): boolean {
  const config = hostConfig as { plugins?: { entries?: Record<string, { hooks?: Record<string, unknown> }> } };
  const hooks = config?.plugins?.entries?.[pluginId]?.hooks;
  return hooks?.allowConversationAccess === true && hooks.allowPromptModification !== false && hooks.allowPromptInjection !== false;
}

export function registerOpenVikingPromptRecallHook(api: HookApi, flow: FlowRuntime, cfg: Record<string, any>, logger: { warn: (message: string) => void }) {
  // Cache the promise too: concurrent retries must share the accepted context.
  const recalledTurns = new Map<string, Promise<string>>();
  api.on("before_prompt_build", async (event, ctx) => {
    const payload = flow.prepare({ ...event, ...ctx });
    if (payload.skip) return undefined;
    const session = payload.sessionId || payload.sessionKey;
    const key = session && payload.currentUserMessageId
      ? `${session}\u0000${payload.peer}\u0000${payload.currentUserMessageId}` : undefined;
    let pending = key ? recalledTurns.get(key) : undefined;
    if (!pending) {
      pending = flow.run("before_prompt_build", payload).then(({ output }) => output.context || "");
      if (key) {
        recalledTurns.set(key, pending);
        if (recalledTurns.size > 64) recalledTurns.delete(recalledTurns.keys().next().value!);
      }
    }
    try {
      const context = await pending;
      return context ? { prependContext: context } : undefined;
    } catch (error) {
      if (key) recalledTurns.delete(key);
      logger.warn(`openviking: recall failed: ${String(error)}`);
      return undefined;
    }
  }, { timeoutMs: cfg.recallTimeoutMs + 2_000 });
}
