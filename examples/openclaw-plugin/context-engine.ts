import { createHash } from "node:crypto";
import { loadRuntimeCompactionDelegate } from "./plugin/openclaw-runtime-compaction.js";
import type { FlowRuntime } from "./flow-runtime.js";

function usesDeferredTurnCapture(version: string | undefined): boolean | undefined {
  const match = version?.trim().match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!match) return undefined;
  const parts = match.slice(1, 4).map(Number);
  if (!parts.every(Number.isSafeInteger)) return undefined;
  const [year, month, day] = parts;
  // OpenClaw uses 0.0.0 when version metadata cannot be resolved. More generally,
  // versions outside our supported range cannot prove who owns capture.
  if (year < 2026 || (year === 2026 && (month < 5 || (month === 5 && day < 27)))) {
    return undefined;
  }
  const boundary = year === 2026 && month === 9 && day === 3;
  // The 9.3 prerelease train can straddle the host change. Numeric packaging
  // revisions (-1, -2, ...) refer to the stable release; do not guess for betas.
  if (boundary && match[4] && !/^\d+$/.test(match[4])) return undefined;
  return year > 2026 || (year === 2026 && (month > 9 || (month === 9 && day >= 3)));
}

/** The host owns history and compaction. This slot only acknowledges durable turns. */
export function createMemoryOpenVikingContextEngine(params: {
  hostVersion?: string;
  flow: FlowRuntime;
  logger: { warn: (message: string) => void };
}) {
  const deferred = usesDeferredTurnCapture(params.hostVersion);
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
      if (deferred === undefined) {
        throw new Error(`openviking: cannot select turn capture for OpenClaw version ${params.hostVersion ?? "(missing)"}`);
      }
      // Before 9.3 the host still calls afterTurn for admitted turns.
      if (deferred) {
        const { outcome } = await params.flow.run("commitTurn", input);
        if (outcome.error || (outcome.capture?.held ?? 0) > 0) {
          throw new Error(`openviking: turn was not accepted (${outcome.error || "capture held"})`);
        }
      }
      return { status: "committed" as const };
    },
    // Newer OpenClaw suppresses this for admitted turns, but independent runners
    // continue to call it. Never disable it globally based on the host version.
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
