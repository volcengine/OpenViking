/**
 * When a session is committed. The plugin commits at a compaction and at a
 * session end. In between OpenViking commits by itself: the session carries
 * this config's auto-commit policy, and the server checks the token threshold
 * on every message write and the idle time where its idle commit is on.
 * Needs a server that can set a policy on an existing session (0.4.14 or later).
 */

import { createHash } from "node:crypto";

import { commitAgentSession } from "../agent-hook-runtime.mjs";

// The shortest idle timeout the server accepts; 0 turns the idle commit off.
const MIN_IDLE_COMMIT_SECONDS = 300;

export const COMMIT_BODY = { keep_recent_count: 0 };

/**
 * The auto-commit policy this config asks the server to hold. Every field is
 * named: the server fills a missing one from its own defaults. The idle commit
 * only runs where the server has `memory.session_auto_commit.enabled`.
 */
export function sessionCommitPolicy(cfg) {
  const idle = Number(cfg.commitIdleSeconds) || 0;
  return {
    pending_token_threshold: cfg.commitTokenThreshold,
    message_count_threshold: 0,
    idle_timeout_seconds: idle > 0 ? Math.max(MIN_IDLE_COMMIT_SECONDS, idle) : 0,
    keep_recent_count: COMMIT_BODY.keep_recent_count,
    min_commit_interval_seconds: 0,
  };
}

/** Which server and user a session's policy was set for: a session can outlive a change of connection. */
function policyTarget(cfg) {
  const target = [cfg.baseUrl || cfg.endpoint, cfg.apiKey, cfg.account, cfg.user];
  return createHash("sha256").update(JSON.stringify(target)).digest("hex").slice(0, 12);
}

/**
 * Give the session this config's auto-commit policy before its messages are
 * written. A server that runs the idle commit on a timer sets the timer when
 * messages arrive, from the policy the session has then; changing the policy
 * later does not move it. So the session is created with the policy, and one
 * that exists already gets it before the next write. Returns the state fields
 * that changed: a policy the server did not take is offered again next time.
 */
export async function ensureCommitPolicy(ctx, state) {
  const { cfg, fetchJSON, sessionId, log } = ctx;
  const policy = sessionCommitPolicy(cfg);
  const commitPolicy = JSON.stringify(policy);
  const commitPolicyTarget = policyTarget(cfg);
  if (state.commitPolicy === commitPolicy && state.commitPolicyTarget === commitPolicyTarget) return {};
  // The write that follows matters more, so a slow server cannot spend its time here.
  const options = { timeoutMs: ctx.budgetMs ? Math.min(cfg.timeoutMs, ctx.budgetMs / 4) : cfg.timeoutMs };
  let result = await fetchJSON("/api/v1/sessions", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId, auto_commit_policy: policy }),
  }, options);
  if (result.status === 409) {
    result = await fetchJSON(`/api/v1/sessions/${encodeURIComponent(sessionId)}/config`, {
      method: "PATCH",
      body: JSON.stringify({ auto_commit_policy: policy }),
    }, options);
  }
  log("commit_policy", { ok: result.ok, status: result.status });
  return result.ok ? { commitPolicy, commitPolicyTarget } : {};
}

/**
 * After a capture that settled `captured` messages: count them, and commit at
 * a boundary ("compact" or "end"). Returns the state fields that changed.
 */
export async function commitWhenDue(ctx, state, { boundary, captured }) {
  const { cfg, fetchJSON, sessionId, log } = ctx;
  const next = { capturedSinceCommit: Number(state.capturedSinceCommit || 0) + captured };
  if (boundary && next.capturedSinceCommit > 0 && (boundary !== "compact" || cfg.autoCommitOnCompact !== false)) {
    const committed = await commitAgentSession(fetchJSON, sessionId, log, COMMIT_BODY, ctx.cfg);
    if (committed.ok || committed.pendingQueued) next.capturedSinceCommit = 0;
    if (committed.ok) ctx.outcome.committed = true;
  }
  return next;
}
