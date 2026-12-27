import type { FlowRuntime } from "../flow-runtime.js";
import type { HookApi } from "./openviking-prompt-recall-hook.js";

export function registerOpenVikingLifecycleHooks(api: HookApi, flow: FlowRuntime, logger: { warn: (message: string) => void }) {
  for (const event of ["session_start", "before_compaction", "after_compaction", "before_reset", "session_end"]) {
    api.on(event, async (input, ctx) => {
      if (event === "session_end" && input?.reason === "compaction") return;
      try {
        // Turns are captured by the engine. Boundary message arrays can contain
        // already-captured history; these hooks only replay or commit the session.
        await flow.run(event, { ...input, ...ctx, messages: [] });
      } catch (error) {
        logger.warn(`openviking: ${event} failed: ${String(error)}`);
      }
    });
  }
}
