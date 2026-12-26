/**
 * A user prompt: recall for it, and deliver what an earlier event that could
 * not reach the model left waiting (the profile, the session-history note).
 */

import {
  getAgentSession,
  readHookState,
  recallDetailsForPrompt,
  stableHash,
  withAgentHookLock,
  writeHookState,
} from "../agent-hook-runtime.mjs";
import { isCaptureEnabled } from "../capture-utils.mjs";
import { appendNote } from "./notes.mjs";
import { deliverPointer } from "./pointer.mjs";
import { archiveBlock, contextBlock, profileBlock } from "./start.mjs";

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
    const profiles = async () => {
      const blocks = [];
      if (profileStale || (firstPrompt && !profileInjected)) {
        const profile = await profileBlock(ctx);
        if (profile) {
          blocks.push(profile);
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
      // Context recall can persist a dedup ledger. Hosts that open sessions
      // lazily must not let this read create an otherwise empty session.
      const sessionId = !host.facts?.sessionOnCapture
        || await getAgentSession(ctx.fetchJSON, ctx.sessionId)
        ? ctx.sessionId : "";
      const details = await recallDetailsForPrompt(ctx.fetchJSON, ctx.cfg, prompt, ctx.cwd, ctx.log, {
        sessionId,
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
      archivePending: undefined,
      ...(compaction !== undefined ? { profileCompaction: compaction } : {}),
      ...(firstPrompt ? { profileInjected } : {}),
    }, ctx.cfg);
    return parts.join("\n\n");
  }, { hookStateDir: ctx.cfg.hookStateDir });
  return context ? { context } : {};
}
