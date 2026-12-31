import { runStage } from "./shared/flow/index.mjs";
import { nativeSessionId } from "./shared/flow/tool.mjs";
import { makeAgentFetchJSON, readHookState, writeHookState } from "./shared/agent-hook-runtime.mjs";
import {
  bucketChildForPeer,
  peerBucketMemoryPolicy,
  projectBucketList,
  wrapDecodeForBucket,
} from "./project-peer.mjs";

/**
 * Ensure the bucket's OpenViking session exists with the required `memory_policy`
 * before any message is written. `POST /sessions` persists `memory_policy` on
 * creation (409 means it already exists and keeps its stored policy; flow's own
 * `ensureCommitPolicy` only updates `auto_commit_policy` via PATCH afterwards).
 *
 * Returns `true` when the session is known to carry the right policy, `false`
 * when it could not be created/confirmed (caller must skip writing so unrouted
 * memories never leak into global self memory).
 */
export async function ensurePeerBucketSession(fetchJSON, sessionId, peer, timeoutMs) {
  const res = await fetchJSON("/api/v1/sessions", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, memory_policy: peerBucketMemoryPolicy(peer) }),
  }, timeoutMs ? { timeoutMs } : undefined);
  if (res?.ok || res?.status === 409) return true;
  return false;
}

/**
 * Capture new turns into per-project OpenViking sub-sessions (plus a global
 * fallback sub-session), each with its own flow cursor/state file and lock.
 *
 * Buckets are dispatched sequentially inside the caller's session queue; buckets
 * with no new turns are skipped after a local cursor/decode preview (zero HTTP).
 */
export async function runProjectBucketCapture({
  host,
  stageEvent = "reply",
  payload,
  cfg,
  runStageFn = runStage,
}) {
  const baseRead = host.read(stageEvent, payload) || {};
  const nativeId = nativeSessionId(host, stageEvent, payload, baseRead);
  const baseSession = baseRead.session || `magpie-${payload.scope || nativeId}`;
  const buckets = projectBucketList(cfg.projectPeerRouting);
  const mainState = await readHookState(host.id, nativeId, cfg);
  const seedCursor = mainState.cursor && typeof mainState.cursor === "object" ? mainState.cursor : {};

  const cwd = baseRead.cwd || payload.cwd || "";
  const budgetTimeout = cfg.captureTimeoutMs || cfg.timeoutMs || 10000;
  const { fetchJSON } = makeAgentFetchJSON(cfg, cwd, {
    defaultTimeoutMs: budgetTimeout,
    minTimeoutMs: host.minRequestMs,
    requireJsonBody: true,
  });
  const sessionTimeoutMs = Math.max(1000, Math.min(cfg.timeoutMs || budgetTimeout, budgetTimeout));

  const summary = { buckets: [] };
  for (const peer of buckets) {
    const child = bucketChildForPeer(peer);
    const stateKey = `${nativeId}__${child}`;
    let bucketState = await readHookState(host.id, stateKey, cfg);
    if (bucketState.cursor === undefined) {
      bucketState = { ...bucketState, cursor: seedCursor };
      await writeHookState(host.id, stateKey, bucketState, cfg);
    }
    const cursor = bucketState.cursor;
    const bucketDecode = wrapDecodeForBucket(host.decode, peer);

    // Local preview with identical inputs to flow/capture.mjs's host.decode call
    // (magpie has transcript: false, decode reads payload). Avoids empty OV sessions.
    const preview = bucketDecode({ text: "", cursor, notes: [], payload, cfg });
    if (!preview || !Array.isArray(preview.turns) || preview.turns.length === 0) continue;

    const sessionId = `${baseSession}__${child}`;
    let ensured = false;
    try {
      ensured = await ensurePeerBucketSession(fetchJSON, sessionId, peer, sessionTimeoutMs);
    } catch {
      ensured = false;
    }
    if (!ensured) {
      // Never let flow create a bucket session without its guard memory_policy.
      summary.buckets.push({ peer, sessionId, status: "session_unavailable" });
      continue;
    }

    const outcome = {};
    const bucketHost = {
      ...host,
      read: (ev, p, opts) => ({
        ...(host.read(ev, p, opts) || {}),
        session: sessionId,
        child,
        legacy: undefined,
      }),
      decode: bucketDecode,
    };
    await runStageFn(bucketHost, stageEvent, payload, { cfg, outcome });
    summary.buckets.push({
      peer,
      sessionId,
      status: outcome.capture ? "ok" : "ran",
      capture: outcome.capture,
      committed: Boolean(outcome.committed),
    });
  }
  return summary;
}
