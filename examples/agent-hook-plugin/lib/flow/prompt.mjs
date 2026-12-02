/**
 * A user prompt: recall for it, and deliver what an earlier event that could
 * not reach the model left waiting (the profile, the session-history note).
 */

import {
  readHookState,
  recallDetailsForPrompt,
  stableHash,
  withAgentHookLock,
  writeHookState,
} from "../agent-hook-runtime.mjs";
import { isCaptureEnabled } from "../capture-utils.mjs";
import { estimateContextTokens, fitContextBlocks } from "../context-budget.mjs";
import { appendNote } from "./notes.mjs";
import { deliverPointer } from "./pointer.mjs";
import { archiveBlock, contextBlock, profileBlock } from "./start.mjs";

const DUPLICATE_PROMPT_MS = 500;

export async function promptSubmit(ctx) {
  const { host, read, logError } = ctx;
  const prompt = read.prompt || "";
  if (!prompt) return {};
  const context = await withAgentHookLock(host.id, ctx.stateKey, async (stateFile) => {
    const state = await readHookState(host.id, ctx.stateKey);
    const promptHash = stableHash(prompt);
    const now = Date.now();
    const duplicate = read.eventId
      ? state.promptEventId === read.eventId
      : state.promptHash === promptHash && now - Number(state.promptAt || 0) < DUPLICATE_PROMPT_MS;
    if (duplicate && ctx.availableTokens === undefined && !read.replayContext) return "";
    // Provider retries keep the original blocks, even when a smaller model
    // cannot take all of them. Older state only has the combined string.
    const cached = duplicate && read.replayContext ? state.promptContextParts : undefined;
    if (duplicate && state.promptContext && !cached) return fitContextBlocks([state.promptContext], ctx.availableTokens)[0];

    const parts = [];
    const contextParts = cached ? { ...cached } : {};
    let remaining = ctx.availableTokens;
    const append = block => {
      const fitted = fitContextBlocks([block || ""], remaining)[0];
      if (!fitted) return false;
      parts.push(fitted);
      if (remaining !== undefined) remaining = Math.max(0, remaining - estimateContextTokens(fitted + "\n\n"));
      return true;
    };
    const firstPrompt = host.facts?.profileAt === "firstPrompt";
    let profileInjected = Boolean(state.profileInjected);
    // A host without a compaction event names its latest compaction here.
    const { compaction } = read;
    let profileStale = Boolean(state.profileStale)
      || (compaction !== undefined && compaction !== state.profileCompaction);
    if (cached?.profile !== undefined || profileStale || (firstPrompt && !profileInjected)) {
      const profile = cached?.profile ?? await profileBlock(ctx);
      contextParts.profile = profile;
      if (profile && append(profile)) {
        profileInjected = true;
        profileStale = false;
      }
    }

    if (cached?.archive !== undefined || state.archivePending) {
      const max = Number(ctx.cfg.sessionStartMaxBytes) || 0;
      const archive = cached?.archive ?? contextBlock("session-start",
        await archiveBlock(ctx, Math.floor(max / 2), true).catch(() => ""));
      contextParts.archive = archive;
      if (archive) append(archive);
    }

    let recallBlock = cached ? cached.recall : state.promptHash === promptHash ? state.recallBlock : "";
    let recallStage = cached ? state.promptRecallStage : undefined;
    let recallBudget = cached ? state.promptRecallBudget : undefined;
    // An exhausted budget is retryable only when this attempt has more room.
    // A cached result, no hits, filtering or errors do not trigger another search.
    const retryRecall = cached && recallStage === "budget_exhausted"
      && (remaining === undefined
        ? recallBudget !== undefined
        : remaining >= 64 && typeof recallBudget === "number" && remaining > recallBudget);
    if (!recallBlock && (!cached || retryRecall)) {
      const recall = await recallDetailsForPrompt(ctx.fetchJSON, ctx.cfg, prompt, ctx.cwd, ctx.log, {
        sessionId: ctx.sessionId,
        availableTokens: remaining,
        runCompressor: await host.compress?.(ctx.cfg, ctx.log, ctx),
      }).catch((error) => {
        logError("recall", error);
        return { block: "", stage: "error" };
      });
      recallBlock = recall.block || null;
      recallStage = recall.stage;
      recallBudget = remaining;
      ctx.outcome.recall = { ...recall, block: undefined, latencyMs: Date.now() - now };
    }
    contextParts.recall = recallBlock || "";
    if (recallBlock) append(recallBlock);

    const delivered = cached?.pointer !== undefined
      ? { pointer: cached.pointer, state } : deliverPointer(ctx, state);
    contextParts.pointer = delivered.pointer;
    if (delivered.pointer) append(delivered.pointer);
    if (read.note && isCaptureEnabled(ctx.cfg)) await appendNote(stateFile, read.note, now);

    await writeHookState(host.id, ctx.stateKey, {
      ...delivered.state,
      promptHash,
      promptEventId: read.eventId || "",
      promptAt: now,
      recallBlock,
      promptContext: parts.join("\n\n"),
      ...(read.replayContext ? {
        promptContextParts: contextParts,
        promptRecallStage: recallStage,
        promptRecallBudget: recallBudget,
      } : {}),
      profileStale,
      archivePending: undefined,
      ...(compaction !== undefined ? { profileCompaction: compaction } : {}),
      ...(firstPrompt ? { profileInjected } : {}),
    });
    return parts.join("\n\n");
  });
  return context ? { context } : {};
}
