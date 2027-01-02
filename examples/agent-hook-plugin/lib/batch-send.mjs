import { drainSessionPending, enqueue, listPending } from "./pending-queue.mjs";
import { isRetryableWriteFailure } from "./retryable.mjs";

export const BATCH_LIMIT = 100;

export function isRetryableSendFailure(res) {
  return isRetryableWriteFailure(res);
}

function makeResult() {
  return {
    sent: 0,
    queued: 0,
    enqueueFailed: 0,
    failed: 0,
    refused: 0,
    status: 0,
    retryable: false,
    usedBatch: true,
    lastError: null,
  };
}

function recordFailure(result, res, retryable, requestSize) {
  result.retryable = retryable;
  result.status = Number(res?.status || 0);
  result.lastError = res?.error ?? res ?? null;
  if (!retryable) result.refused = requestSize;
}

async function enqueueRemainder(sessionId, payloads, startIndex, result, retryable, res, requestSize, options = {}) {
  recordFailure(result, res, retryable, requestSize);

  if (!retryable) {
    result.failed += Math.max(0, payloads.length - startIndex);
    return result;
  }

  const baseCreatedAt = Math.max(Date.now(), (options.createdAfter || 0) + 1);
  for (let i = startIndex; i < payloads.length; i++) {
    const queued = await enqueue("addMessage", sessionId, payloads[i], {
      pendingDir: options.pendingDir,
      createdAt: baseCreatedAt + (i - startIndex),
    });
    if (!queued.ok) {
      // Stop at the first enqueue failure so queued entries stay a contiguous
      // prefix: consumers mark the first sent+queued payloads as captured, so
      // skipping a payload here and queueing a later one would silently drop it.
      result.enqueueFailed += payloads.length - i;
      return result;
    }
    result.queued++;
  }
  return result;
}

async function sendSerial(fetchJSON, sessionId, payloads, startIndex, opts, result) {
  result.usedBatch = false;
  const encodedSid = encodeURIComponent(sessionId);
  for (let i = startIndex; i < payloads.length; i++) {
    const res = await fetchJSON(`/api/v1/sessions/${encodedSid}/messages`, {
      method: "POST",
      body: JSON.stringify(payloads[i]),
    });
    if (res?.ok) {
      result.sent++;
      await opts.onSent?.(1);
      continue;
    }

    const retryable = isRetryableSendFailure(res);
    if (opts.enqueueOnRetryable) {
      return enqueueRemainder(sessionId, payloads, i, result, retryable, res, 1, opts);
    }
    recordFailure(result, res, retryable, 1);
    result.failed += payloads.length - i;
    return result;
  }
  return result;
}

/**
 * Send add-message payloads in server-sized batches with serial fallback.
 *
 * @param {Function} fetchJSON - (path, init) => { ok, status, result?, error? }
 * @param {string} sessionId - OpenViking session id
 * @param {Array<object>} payloads - sanitized add-message request bodies
 * @param {object} opts
 * @param {boolean} opts.enqueueOnRetryable - enqueue unsent payloads after a retryable failure
 * @param {Function} opts.onSent - called with the number of messages durably sent after each success
 * @returns {Promise<{sent:number,queued:number,enqueueFailed:number,failed:number,refused:number,status:number,retryable:boolean,usedBatch:boolean,lastError:any}>}
 *   `status` is the HTTP status of the response that stopped the send, 0 when none did.
 *   `failed` counts every payload not delivered once a request failed for good;
 *   `refused` only those in that request, which the server refused with an HTTP
 *   error (4xx) and will never take. A 2xx answer that could not be read (a
 *   gateway's login page) is retryable and queued like a network error.
 */
export async function sendSessionMessages(fetchJSON, sessionId, payloads, opts = {}) {
  const result = makeResult();
  const messages = Array.isArray(payloads) ? payloads : [];
  if (messages.length === 0) return result;

  // Startup replay owns delivery while live handlers only persist new turns.
  // Include timestamps already on disk so this prefix stays behind the backlog.
  if (opts.queueOnly) {
    const pending = (await listPending(opts)).filter(({ entry }) => entry.sessionId === sessionId);
    const createdAfter = pending.reduce((latest, { entry }) => Math.max(latest, Number(entry.createdAt) || 0), opts.createdAfter || 0);
    return enqueueRemainder(sessionId, messages, 0, result, true,
      { status: 0, error: { message: "startup replay is pending" } }, messages.length,
      { ...opts, createdAfter });
  }

  // Earlier turns of this session may still be queued. Replay them first so the
  // new turns follow them; queue the new turns behind them only if they stay queued.
  if (opts.enqueueOnRetryable) {
    const pending = await drainSessionPending(fetchJSON, sessionId, opts.log, opts);
    if (pending.length) {
      const createdAfter = pending.reduce((latest, { entry }) => Math.max(latest, Number(entry.createdAt) || 0), 0);
      return enqueueRemainder(sessionId, messages, 0, result, true,
        { status: 0, error: { message: "earlier session writes are pending" } }, messages.length,
        { ...opts, createdAfter });
    }
  }

  const encodedSid = encodeURIComponent(sessionId);
  for (let start = 0; start < messages.length; start += BATCH_LIMIT) {
    const chunk = messages.slice(start, start + BATCH_LIMIT);
    const res = await fetchJSON(`/api/v1/sessions/${encodedSid}/messages/batch`, {
      method: "POST",
      body: JSON.stringify({ messages: chunk }),
    });

    if (res?.ok) {
      result.sent += chunk.length;
      await opts.onSent?.(chunk.length);
      continue;
    }

    const status = Number(res?.status || 0);
    if (status === 404 || status === 405) {
      return sendSerial(fetchJSON, sessionId, messages, start, opts, result);
    }

    const retryable = isRetryableSendFailure(res);
    if (opts.enqueueOnRetryable) {
      return enqueueRemainder(sessionId, messages, start, result, retryable, res, chunk.length, opts);
    }
    recordFailure(result, res, retryable, chunk.length);
    result.failed += messages.length - start;
    return result;
  }

  return result;
}
