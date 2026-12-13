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
import { readTranscript } from "./capture.mjs";
import { appendNote } from "./notes.mjs";
import { deliverPointer } from "./pointer.mjs";
import { archiveBlock, contextBlock, profile as loadProfile, profileBlock } from "./start.mjs";

const DUPLICATE_PROMPT_MS = 500;

export async function promptSubmit(ctx) {
  const { host, read, logError } = ctx;
  const prompt = read.prompt || "";
  if (!prompt) return {};
  const context = await withAgentHookLock(host.id, ctx.stateKey, async (stateFile) => {
    const state = await readHookState(host.id, ctx.stateKey, ctx.cfg);
    const counterpart = host.facts?.peer === "counterpart";
    const peerId = ctx.peer?.peerId || "";
    const promptHash = stableHash(counterpart ? `${peerId}\0${prompt}` : prompt);
    const now = Date.now();
    const duplicate = read.eventId
      ? state.promptEventId === read.eventId && (!counterpart || state.promptPeer === peerId)
      : state.promptHash === promptHash && now - Number(state.promptAt || 0) < DUPLICATE_PROMPT_MS;
    const { compaction } = read;
    const compacted = compaction !== undefined && compaction !== state.profileCompaction;
    if (duplicate && !state.profileStale && !compacted) return "";

    const parts = [];
    const firstPrompt = host.facts?.profileAt === "firstPrompt";
    let profileInjected = Boolean(state.profileInjected);
    // A host without a compaction event names its latest compaction here.
    let profileStale = Boolean(state.profileStale) || compacted;
    const profiledPeers = new Set(compacted ? [] : state.profiledPeers || []);
    let profileHash;
    const profiles = async () => {
      const blocks = [];
      const missing = host.facts?.retryEmptyStart && !state.profileHash && !profileInjected;
      if (profileStale || missing || (firstPrompt && !profileInjected)) {
        const profile = await loadProfile(ctx);
        if (profile) {
          const block = contextBlock("session-start", profile);
          const inherited = missing && !state.lastSessionStartAt && !profileStale && host.hasProfile
            ? await readTranscript(host, read.transcript) : null;
          if (inherited?.status !== "ok" || !host.hasProfile(inherited.text, block)) blocks.push(block);
          if (host.facts?.retryEmptyStart) profileHash = stableHash(profile);
          profileInjected = true;
          profileStale = false;
        }
      }
      if (counterpart && peerId && !profiledPeers.has(peerId)) {
        const profile = await profileBlock(ctx, { peerOnly: true, userOnly: false });
        if (profile) {
          blocks.push(profile);
          profiledPeers.add(peerId);
        }
      }
      return blocks;
    };
    const recall = async () => {
      if (state.promptHash === promptHash && state.recallBlock) return state.recallBlock;
      const details = await recallDetailsForPrompt(ctx.fetchJSON, ctx.cfg, prompt, ctx.cwd, ctx.log, {
        sessionId: ctx.sessionId,
        peer: ctx.peer,
        strictPeerScope: counterpart || host.facts?.strictPeerScope,
        runCompressor: await host.compress?.(ctx.cfg, ctx.log, ctx),
      }).catch((error) => {
        logError("recall", error);
        return { block: "", stage: "error" };
      });
      ctx.outcome.recall = { ...details, block: undefined, latencyMs: Date.now() - now };
      return details.block || null;
    };
    const [profileBlocks, archive, recallBlock] = await Promise.all([
      profiles(),
      state.archivePending
        ? archiveBlock(ctx, Math.floor((Number(ctx.cfg.sessionStartMaxBytes) || 0) / 2), true).catch(() => "")
        : "",
      recall(),
    ]);
    parts.push(...profileBlocks);
    if (archive) parts.push(contextBlock("session-start", archive));
    if (recallBlock) parts.push(recallBlock);

    const delivered = deliverPointer(ctx, state);
    if (delivered.pointer) parts.push(delivered.pointer);
    if (read.note && isCaptureEnabled(ctx.cfg)) await appendNote(stateFile, read.note, now);

    await writeHookState(host.id, ctx.stateKey, {
      ...delivered.state,
      promptHash,
      promptEventId: read.eventId || "",
      promptAt: now,
      ...(counterpart ? { promptPeer: peerId, profiledPeers: [...profiledPeers] } : {}),
      recallBlock,
      profileStale,
      ...(profileHash ? { profileHash } : {}),
      archivePending: undefined,
      ...(compaction !== undefined ? { profileCompaction: compaction } : {}),
      ...(firstPrompt ? { profileInjected } : {}),
    }, ctx.cfg);
    return parts.join("\n\n");
  }, { hookStateDir: ctx.cfg.hookStateDir });
  return context ? { context } : {};
}
