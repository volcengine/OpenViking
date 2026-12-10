/**
 * Local pending queue for offline resilience.
 *
 * When the OpenViking server is temporarily unreachable, write operations
 * (addMessage, commitSession) serialize their payloads to
 * `~/.openviking/pending/` as JSON files. The queue is replayed in small
 * batches, either at session-start (consuming retry budgets, with
 * maxRetries/TTL) or by a long-running drainer that passes
 * `consumeRetries: false` so transient failures stay retryable.
 *
 * Each file contains: { type, sessionId, payload, createdAt, retries, dedupKey }
 *
 * Config (env vars):
 *   OPENVIKING_PENDING_DIR         pending queue directory
 *                                  (default: ~/.openviking/pending)
 *   OPENVIKING_PENDING_MAX_RETRIES max retry attempts per item (default: 3)
 *   OPENVIKING_PENDING_TTL_DAYS    max age in days before stale cleanup
 *                                  (default: 7)
 *   OPENVIKING_PENDING_REPLAY_LIMIT max items replayed per session-start
 *                                  (default: 50)
 */

import { mkdir, readdir, readFile, rename, writeFile, unlink, stat, chmod, utimes } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { userOvDir } from "./home.mjs";
import { isRetryableFailure, isRetryableWriteFailure } from "./retryable.mjs";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_TTL_DAYS = 7;
const DEFAULT_REPLAY_LIMIT = 50;
const PROCESSING_STALE_MS = 10 * 60 * 1000;
const DEFAULT_PENDING_DIR = () => join(userOvDir(), "pending");

// Pending queue files may contain raw memory payload / transcript content.
// Use restrictive permissions explicitly so we don't depend on umask.
//   - dir: 0o700  (owner: rwx; group/other: none)
//   - file: 0o600 (owner: rw;  group/other: none)
const PENDING_DIR_MODE = 0o700;
const PENDING_FILE_MODE = 0o600;

/**
 * Ensure the pending directory exists with 0o700 permissions. If the
 * directory was created by a previous version of this code (or by hand)
 * with looser permissions, best-effort chmod it on first use.
 */
async function ensurePendingDir(dir) {
  await mkdir(dir, { recursive: true, mode: PENDING_DIR_MODE });
  try {
    await chmod(dir, PENDING_DIR_MODE);
  } catch {
    // Best effort: chmod may fail on some platforms (e.g. Windows); not fatal.
  }
}

function getPendingDir({ pendingDir } = {}) {
  return pendingDir || process.env.OPENVIKING_PENDING_DIR || DEFAULT_PENDING_DIR();
}

function getMaxRetries() {
  const v = parseInt(process.env.OPENVIKING_PENDING_MAX_RETRIES || "", 10);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_MAX_RETRIES;
}

function getTTLDays() {
  const v = parseInt(process.env.OPENVIKING_PENDING_TTL_DAYS || "", 10);
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_TTL_DAYS;
}

function getReplayLimit(hostLimit) {
  const v = parseInt(process.env.OPENVIKING_PENDING_REPLAY_LIMIT || "", 10);
  if (Number.isFinite(v) && v > 0) return v;
  return hostLimit > 0 ? hostLimit : DEFAULT_REPLAY_LIMIT;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function makeDedupKey(type, sessionId, payload) {
  return createHash("sha256")
    .update(type)
    .update("\n")
    .update(sessionId)
    .update("\n")
    .update(stableStringify(payload))
    .digest("hex");
}

function pendingFilename(dedupKey, retries = 0) {
  return `${dedupKey}_${Math.max(0, Number(retries) || 0)}.json`;
}

function retryFilename(filename, retries) {
  const bare = filename.replace(/\.(json|processing)$/, "");
  const nextBare = /_\d+$/.test(bare)
    ? bare.replace(/_\d+$/, `_${retries}`)
    : `${bare}_${retries}`;
  return `${nextBare}.json`;
}

function processingFilename(filename) {
  return filename.replace(/\.json$/, ".processing");
}

function pendingFromProcessingFilename(filename) {
  return filename.replace(/\.processing$/, ".json");
}

function isRetryableReplayFailure(res) {
  return isRetryableWriteFailure(res);
}

async function readEntry(dir, filename) {
  const raw = await readFile(join(dir, filename), "utf-8");
  return JSON.parse(raw);
}

async function findExistingByDedupKey(dir, dedupKey) {
  let files;
  try {
    files = await readdir(dir);
  } catch {
    return null;
  }

  // Fast path: filenames are `${dedupKey}_${retries}.json` (or
  // .processing). `dedupKey` is a sha256 hex produced by makeDedupKey
  // (no underscores), so `${dedupKey}_` is a unique prefix per key.
  // Filter on prefix BEFORE opening the file to avoid readFile +
  // JSON.parse on every entry in the directory on every enqueue call —
  // the previous implementation was O(n²) in queue size. Worst case here
  // is O(n) readdir entries, but only the (typically single) prefix
  // match actually gets opened and parsed.
  const prefix = `${dedupKey}_`;

  for (const f of files) {
    if (!f.startsWith(prefix)) continue;
    if (!f.endsWith(".json") && !f.endsWith(".processing")) continue;
    try {
      const entry = await readEntry(dir, f);
      if (entry?.dedupKey === dedupKey) return { filename: f, entry };
    } catch {
      // Corrupted file - ignore for dedup lookup.
    }
  }
  return null;
}

async function recoverStaleProcessing(dir) {
  let files;
  try {
    files = await readdir(dir);
  } catch {
    return 0;
  }

  const now = Date.now();
  let recovered = 0;
  for (const f of files) {
    if (!f.endsWith(".processing")) continue;
    const from = join(dir, f);
    try {
      const s = await stat(from);
      if (now - s.mtimeMs < PROCESSING_STALE_MS) continue;
      const to = join(dir, pendingFromProcessingFilename(f));
      await rename(from, to);
      recovered++;
    } catch {
      // Best effort. A concurrent process may have already handled it.
    }
  }
  return recovered;
}

/**
 * Enqueue a failed operation to local disk.
 *
 * @param {string} type - "addMessage" or "commitSession"
 * @param {string} sessionId - OV session ID
 * @param {object} payload - the data that failed to send
 * @param {object} options
 * @param {number} options.createdAt - optional queue timestamp override
 */
export async function enqueue(type, sessionId, payload, options = {}) {
  const dir = getPendingDir(options);
  const now = Number.isFinite(options.createdAt) ? options.createdAt : Date.now();
  const dedupKey = makeDedupKey(type, sessionId, payload);
  const filename = pendingFilename(dedupKey, 0);
  const entry = {
    type,
    sessionId,
    payload,
    createdAt: now,
    retries: 0,
    dedupKey,
  };

  try {
    await ensurePendingDir(dir);
  } catch (err) {
    return { ok: false, error: err?.message || String(err), dedupKey };
  }

  const existing = await findExistingByDedupKey(dir, dedupKey);
  if (existing) {
    return { ok: true, path: existing.filename, deduped: true, dedupKey };
  }

  try {
    await writeFile(join(dir, filename), JSON.stringify(entry), {
      encoding: "utf-8",
      flag: "wx",
      mode: PENDING_FILE_MODE,
    });
    pendingMetadata.invalidate(filename, options);
    return { ok: true, path: filename, dedupKey };
  } catch (err) {
    if (err?.code !== "EEXIST") {
      return { ok: false, error: err?.message || String(err), dedupKey };
    }
  }

  const duplicate = await findExistingByDedupKey(dir, dedupKey);
  if (duplicate) {
    return { ok: true, path: duplicate.filename, deduped: true, dedupKey };
  }
  return { ok: false, error: `pending file exists but dedup entry was not readable: ${filename}`, dedupKey };
}

/**
 * Cache queue metadata without retaining message payloads. Queue writers
 * derive canonical filenames from type, session and payload; new files and
 * retry renames are still discovered from disk on every lookup.
 */
function createPendingMetadataLookup() {
  let previousDir;
  let known = new Map();
  const lookup = async function pendingMetadata(options = {}) {
    const dir = getPendingDir(options);
    const previous = dir === previousDir ? known : new Map();
    const current = new Map();
    let files;
    try {
      await recoverStaleProcessing(dir);
      files = await readdir(dir);
    } catch {
      return [];
    }
    const entries = [];
    for (const name of files) {
      if (!name.endsWith(".json")) continue;
      let entry = previous.get(name);
      if (entry !== undefined) {
        current.set(name, entry);
      } else {
        try {
          const stored = await readEntry(dir, name);
          entry = {
            type: stored.type,
            sessionId: stored.sessionId,
            createdAt: stored.createdAt,
            retries: stored.retries,
            dedupKey: stored.dedupKey,
          };
          if (/^[a-f0-9]{64}$/.test(stored.dedupKey)
              && name === pendingFilename(stored.dedupKey, stored.retries)) {
            current.set(name, entry);
          }
        } catch {
          continue; // A concurrent claim or a partially written file can be retried.
        }
      }
      entries.push({ filename: name, entry });
    }
    previousDir = dir;
    known = current;
    return entries;
  };
  // A deleted canonical filename may be reused by a later enqueue with newer
  // metadata, so mutations must invalidate its cached row.
  lookup.invalidate = (filename, options = {}) => {
    const dir = getPendingDir(options);
    if (dir === previousDir) known.delete(filename);
  };
  return lookup;
}

const pendingMetadata = createPendingMetadataLookup();

export function lookupPendingMetadata(options = {}) {
  return pendingMetadata(options);
}

/**
 * List all pending queue entries.
 * Returns array of { filename, entry } sorted by createdAt ascending.
 */
export async function listPending(options = {}) {
  const dir = getPendingDir(options);
  let files;
  try {
    await recoverStaleProcessing(dir);
    files = await readdir(dir);
  } catch {
    return [];
  }

  const entries = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const entry = await readEntry(dir, f);
      entries.push({ filename: f, entry });
    } catch {
      // Corrupted file - skip.
    }
  }

  entries.sort((a, b) => (a.entry.createdAt || 0) - (b.entry.createdAt || 0));
  return entries;
}

/**
 * Atomically claim a pending file for replay. Only the process that successfully
 * renames the file may send the HTTP replay.
 */
export async function claimForReplay(filename, options = {}) {
  if (!filename.endsWith(".json")) return null;
  const dir = getPendingDir(options);
  const claimed = processingFilename(filename);
  try {
    // Recovery measures claim age, not how long the item waited offline.
    // Refresh before publishing .processing so recovery cannot see an old mtime.
    const now = new Date();
    await utimes(join(dir, filename), now, now);
    await rename(join(dir, filename), join(dir, claimed));
    return claimed;
  } catch {
    return null;
  }
}

/**
 * Release a claimed file back to the queue without consuming a retry. The
 * entry keeps its original filename, retry count, and createdAt position, so a
 * later run retries it as if this attempt never happened.
 */
export async function releaseClaim(claimedFilename, options = {}) {
  if (!claimedFilename.endsWith(".processing")) return null;
  const dir = getPendingDir(options);
  const restored = pendingFromProcessingFilename(claimedFilename);
  try {
    await rename(join(dir, claimedFilename), join(dir, restored));
    return restored;
  } catch {
    return null;
  }
}

/**
 * Remove a pending entry after successful replay.
 */
export async function dequeue(filename, options = {}) {
  const dir = getPendingDir(options);
  try {
    await unlink(join(dir, filename));
    pendingMetadata.invalidate(filename, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Increment retry count on a pending entry. Returns false if max retries exceeded.
 */
export async function incrementRetry(filename, entry, options = {}) {
  const dir = getPendingDir(options);
  const maxRetries = getMaxRetries();
  entry.retries = (entry.retries || 0) + 1;

  if (entry.retries > maxRetries) {
    try {
      await unlink(join(dir, filename));
      pendingMetadata.invalidate(filename, options);
    } catch {
      // Best effort.
    }
    return false;
  }

  const newFilename = retryFilename(filename, entry.retries);
  // Atomic write: write to a unique temp file in the same directory, then
  // rename into place. Avoids leaving a half-written JSON if the process
  // crashes mid-write.
  const tmpFilename = `${newFilename}.tmp.${process.pid}.${Date.now()}`;
  try {
    await writeFile(join(dir, tmpFilename), JSON.stringify(entry), {
      encoding: "utf-8",
      flag: "wx",
      mode: PENDING_FILE_MODE,
    });
    await rename(join(dir, tmpFilename), join(dir, newFilename));
    await unlink(join(dir, filename)).catch(() => {});
    pendingMetadata.invalidate(filename, options);
    pendingMetadata.invalidate(newFilename, options);
    return true;
  } catch {
    await unlink(join(dir, tmpFilename)).catch(() => {});
    return false;
  }
}

/**
 * Clean up stale entries older than TTL.
 */
export async function cleanStale(options = {}) {
  const ttlMs = getTTLDays() * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const pending = await listPending(options);
  let cleaned = 0;

  for (const { filename, entry } of pending) {
    const age = now - (entry.createdAt || 0);
    if (age > ttlMs) {
      await dequeue(filename, options);
      cleaned++;
    }
  }
  return cleaned;
}

/**
 * Replay pending entries. Call this during session-start when the server is
 * healthy. Each run processes at most OPENVIKING_PENDING_REPLAY_LIMIT items so
 * a just-recovered server is not hit with an unbounded replay burst.
 *
 * @param {Function} fetchJSON - the configured fetchJSON from makeFetchJSON
 * @param {Function} log - logger function
 * @param {object} [options]
 * @param {string} [options.sessionId] - replay only this session's entries
 * @param {boolean} [options.consumeRetries=true] - when false, retryable
 *   failures release their claim instead of incrementing the retry count, so
 *   a background drainer can keep retrying a transient failure without
 *   burning the session-start retry budget. Exhausted and non-retryable
 *   entries are deleted exactly as in the default mode.
 * @returns {{ replayed: number, failed: number, skipped: number, deferred: number }}
 */
export async function replayPending(fetchJSON, log, options = {}) {
  const consumeRetries = options.consumeRetries !== false;
  const pending = (await listPending(options))
    .filter(({ entry }) => !options.sessionId || entry.sessionId === options.sessionId);

  if (pending.length === 0) {
    return { replayed: 0, failed: 0, skipped: 0, deferred: 0 };
  }

  const replayLimit = getReplayLimit(options.limit);
  log("pending-queue", { count: pending.length, replayLimit, action: "replay-start" });

  let replayed = 0;
  let failed = 0;
  let skipped = 0;
  let deferred = 0;
  let processed = 0;

  for (const { filename, entry } of pending) {
    if (processed >= replayLimit) {
      deferred++;
      continue;
    }

    if ((entry.retries || 0) >= getMaxRetries()) {
      await dequeue(filename, options);
      skipped++;
      continue;
    }

    const claimedFilename = await claimForReplay(filename, options);
    if (!claimedFilename) {
      skipped++;
      continue;
    }
    processed++;

    let res;
    try {
      const encodedSid = encodeURIComponent(entry.sessionId);
      if (entry.type === "addMessage") {
        res = await fetchJSON(`/api/v1/sessions/${encodedSid}/messages`, {
          method: "POST",
          body: JSON.stringify(entry.payload),
        });
      } else if (entry.type === "commitSession") {
        res = await fetchJSON(`/api/v1/sessions/${encodedSid}/commit`, {
          method: "POST",
          body: JSON.stringify(entry.payload || {}),
        });
      } else {
        await dequeue(claimedFilename, options);
        skipped++;
        continue;
      }
    } catch {
      res = { ok: false };
    }

    if (entry.type === "commitSession") {
      log("pending-queue", {
        action: "commit-replay",
        sessionId: entry.sessionId,
        ok: Boolean(res?.ok),
        status: res?.result?.status || res?.status,
        trace_id: res?.traceId || res?.result?.trace_id,
        error: res?.ok ? undefined : res?.error?.message || res?.error?.code,
      });
    }

    if (res?.ok) {
      await dequeue(claimedFilename, options);
      replayed++;
    } else if (!isRetryableReplayFailure(res)) {
      await dequeue(claimedFilename, options);
      skipped++;
    } else {
      if (consumeRetries) {
        await incrementRetry(claimedFilename, entry, options);
      } else {
        const released = await releaseClaim(claimedFilename, options);
        log("pending-queue", {
          action: released ? "replay-deferred" : "release-failed",
          sessionId: entry.sessionId,
          type: entry.type,
          status: res?.result?.status || res?.status,
          retries: entry.retries || 0,
        });
      }
      failed++;
      // One session's rows are ordered, so its replay stops at any failure.
      if (entry.type === "addMessage" || options.sessionId) {
        deferred += Math.max(0, pending.length - processed);
        break;
      }
    }
  }

  const cleaned = await cleanStale(options);

  log("pending-queue", {
    action: "replay-done",
    replayed,
    failed,
    skipped,
    deferred,
    cleaned,
  });

  return { replayed, failed, skipped, deferred };
}

/**
 * Replay this session's queued rows in order while the queue keeps moving, so
 * a live write can follow them instead of overtaking them.
 *
 * @returns the session's rows still queued afterwards (empty when drained).
 */
export async function drainSessionPending(fetchJSON, sessionId, log = () => {}, options = {}) {
  const left = async () => (await listPending(options)).filter(({ entry }) => entry.sessionId === sessionId);
  let rows = await left();
  while (rows.length) {
    let round;
    try {
      round = await replayPending(fetchJSON, log, { consumeRetries: false, pendingDir: options.pendingDir, sessionId });
    } catch {
      break;
    }
    rows = await left();
    if (!(round.replayed > 0) || round.failed > 0) break;
  }
  return rows;
}

/** Whether the queue still holds messages for this session. */
export async function hasPendingWrites(sessionId, options = {}) {
  return (await listPending(options)).some(
    ({ entry }) => entry.type === "addMessage" && entry.sessionId === sessionId,
  );
}

/**
 * Queue a commit that replays after every message queued for this session.
 * Writes can be stamped ahead of the clock (batch remainders are), and dedup
 * would keep an older queued commit at its earlier position, so the session's
 * queued commits are replaced rather than added to.
 */
export async function enqueueCommitAfterWrites(sessionId, payload = {}, options = {}) {
  let lastWrite = 0;
  for (const { filename, entry } of await pendingMetadata(options)) {
    if (entry.sessionId !== sessionId) continue;
    if (entry.type === "addMessage") lastWrite = Math.max(lastWrite, entry.createdAt || 0);
    else if (entry.type === "commitSession") await dequeue(filename, options);
  }
  return enqueue("commitSession", sessionId, payload, {
    pendingDir: options.pendingDir,
    createdAt: Math.max(Date.now(), lastWrite + 1),
  });
}

/**
 * Call before sending a commit. A commit archives only the messages the server
 * already has, and replay sends only what is queued, so a commit that overtakes
 * the session's queued messages leaves them unarchived for good. When the
 * session has queued messages this replays the queue first; if they are still
 * queued afterwards, the commit is queued behind them.
 *
 * @returns {Promise<null | {ok: boolean}>} null when the commit can be sent
 *   now, otherwise the result of queueing it.
 */
export async function deferCommitBehindPendingWrites(fetchJSON, sessionId, payload = {}, log = () => {}, options = {}) {
  // One replay stops at the replay limit; the commit keeps going while the
  // queue moves, so a long queued capture is not left for later session starts.
  while (await hasPendingWrites(sessionId, options)) {
    let round;
    try {
      round = await replayPending(fetchJSON, log, { consumeRetries: false, pendingDir: options.pendingDir });
    } catch {
      break;
    }
    if (!(round.replayed > 0) || round.failed > 0) break;
  }
  if (!(await hasPendingWrites(sessionId, options))) return null;
  return enqueueCommitAfterWrites(sessionId, payload, options);
}

/**
 * Commit a session. The commit waits behind the session's queued writes when it
 * has any, and is queued for replay itself when the server cannot take it now;
 * `queue: false` sends it once and leaves any retry to the caller.
 *
 * Returns the server's answer, with `pendingQueued` set when the commit was
 * parked; a commit parked behind queued writes without being sent comes back as
 * `{ ok: false, deferred: true }`.
 */
export async function commitSession(fetchJSON, sessionId, body = {}, { queue = true, log = () => {}, pendingDir } = {}) {
  if (queue) {
    const deferred = await deferCommitBehindPendingWrites(fetchJSON, sessionId, body, log, { pendingDir });
    if (deferred) {
      return { ok: false, deferred: true, pendingQueued: deferred.ok, pendingEnqueueFailed: !deferred.ok };
    }
  }
  const result = await fetchJSON(`/api/v1/sessions/${encodeURIComponent(sessionId)}/commit`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (queue && !result.ok && isRetryableFailure(result)) {
    let parked = { ok: false };
    try {
      parked = await enqueue("commitSession", sessionId, body, { pendingDir });
    } catch {
      // Reported through pendingEnqueueFailed.
    }
    if (parked.ok) result.pendingQueued = true;
    else result.pendingEnqueueFailed = true;
  }
  return result;
}
