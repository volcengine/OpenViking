import { createHash } from "node:crypto";
import { loadRuntimeCompactionDelegate } from "./plugin/openclaw-runtime-compaction.js";
import type { FlowRuntime } from "./flow-runtime.js";

/** The host owns history and compaction. This slot only acknowledges durable turns. */
export function createMemoryOpenVikingContextEngine(params: {
  flow: FlowRuntime;
  logger: { warn: (message: string) => void };
}) {
  return {
    info: {
      id: "openviking", name: "OpenViking", ownsCompaction: false,
      transcriptSemantics: {
        currentTurnFence: "before-current-turn-entry-v1" as const,
        turnAdvancementIdempotency: "atomic-idempotent-v1" as const,
      },
    },
    async ingest() { return { ingested: false }; },
    async ingestBatch() { return { ingestedCount: 0 }; },
    async assemble(input: { messages: unknown[] }) {
      return { messages: input.messages, estimatedTokens: 0 };
    },
    async compact(input: Record<string, unknown>) {
      const delegate = await loadRuntimeCompactionDelegate();
      return delegate ? delegate(input) : { ok: false, compacted: false, reason: "OpenClaw runtime compactor unavailable" };
    },
    async commitTurn(input: Record<string, any>) {
      // The published 2026.8.1 host already delivers admitted turns here.
      // Honor the durable callback itself; release labels do not select ownership.
      const { outcome } = await params.flow.run("commitTurn", input);
      if (outcome.error || (outcome.capture?.held ?? 0) > 0) {
        throw new Error(`openviking: turn was not accepted (${outcome.error || "capture held"})`);
      }
      return { status: "committed" as const };
    },
    // OpenClaw suppresses this for admitted turns; independent runners still call it.
    async afterTurn(input: Record<string, any>) {
      const messages = Array.isArray(input.messages) ? input.messages : [];
      const advancementKey = `afterTurn:${createHash("sha256").update(JSON.stringify(messages)).digest("hex")}`;
      try {
        const { outcome } = await params.flow.run("afterTurn", {
          ...input, advancementKey, messages: messages.slice(input.prePromptMessageCount || 0),
        });
        if (outcome.error || (outcome.capture?.held ?? 0) > 0) params.logger.warn("openviking: afterTurn capture was not accepted");
      } catch (error) {
        params.logger.warn(`openviking: afterTurn capture failed: ${String(error)}`);
      }
    },
  };
}
