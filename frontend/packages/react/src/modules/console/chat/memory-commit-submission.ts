import {
  readRecoveredMemoryCommit,
  type CommitBatch,
  type CommitResult,
  type memoryCommitRecovery,
} from './memory-commit-recovery.js';
import type { VikingBotChatService } from './types.js';

export function createMemoryCommitSubmission({
  recovery,
  submit,
  readTask,
  pendingWrites,
  signal,
  changed,
  accepted,
}: {
  recovery: ReturnType<typeof memoryCommitRecovery>;
  submit: NonNullable<VikingBotChatService['commitSession']>;
  readTask?: VikingBotChatService['getSessionCommitTask'];
  pendingWrites: (id: string) => Promise<void>;
  signal?: AbortSignal;
  changed: () => void;
  accepted?: (taskId: string) => void;
}) {
  const results = new Map<string, CommitResult>();
  const inFlight = new Map<
    string,
    { ready: Promise<void>; request: Promise<CommitResult> }
  >();
  const batchKey = (batch: CommitBatch) =>
    JSON.stringify([batch.id, batch.checkpoint]);
  const resultFor = (batch: CommitBatch) =>
    recovery.read(batch)?.result ?? results.get(batchKey(batch));

  function submitBatch(
    batch: CommitBatch,
    requestSignal: AbortSignal,
    { recovering = false, retryUnconfirmed = false } = {},
  ) {
    const key = batchKey(batch);
    const completed = resultFor(batch);
    if (completed) {
      return { ready: Promise.resolve(), request: Promise.resolve(completed) };
    }
    const previous = inFlight.get(key);
    if (previous) {
      return previous;
    }
    const ready = recovering
      ? Promise.resolve()
      : pendingWrites(batch.id).then(() => {
          if (!signal?.aborted && !resultFor(batch)) {
            recovery.remember(batch);
          }
        });
    const request = ready
      .then(() =>
        recovery.lock(batch.id, requestSignal, async (claim) => {
          const existing = resultFor(batch);
          if (existing) {
            return existing;
          }
          requestSignal.throwIfAborted();
          const attempted = recovery.attempted(batch);
          const recovered = attempted
            ? await readRecoveredMemoryCommit(batch.id, requestSignal, readTask)
            : undefined;
          // Only a confirmed user action may retry an unconfirmed attempt.
          // Look for an accepted task first and keep the same cross-tab lock for
          // releasing the old attempt and recording the new one.
          const canRetry =
            recovered?.status === 'failed' ||
            (retryUnconfirmed &&
              recovered?.status === 'skipped' &&
              recovered.reason === 'submission_unconfirmed');
          let result: CommitResult;
          if (recovered && recovered.status !== 'failed' && !canRetry) {
            result = recovered;
          } else if (
            await claim(
              () =>
                !requestSignal.aborted &&
                (canRetry || !recovery.attempted(batch)) &&
                recovery.markAttempt(batch),
            )
          ) {
            // Do not drop a prior unconfirmed marker if this retry is
            // cancelled after refreshing its marker but before posting.
            if (
              requestSignal.aborted &&
              (!attempted || recovered?.status === 'failed')
            ) {
              await claim(() => recovery.abandonAttempt(batch));
            }
            requestSignal.throwIfAborted();
            result = await submit(batch.id, requestSignal);
          } else {
            result = {
              status: 'skipped',
              reason: recovery.attempted(batch)
                ? 'submission_unconfirmed'
                : 'storage_unavailable',
            };
          }
          if (result.status === 'accepted' || result.reason === 'no_messages') {
            if (!recovery.complete(batch, result)) {
              results.set(key, result);
            }
            if (result.status === 'accepted') {
              accepted?.(result.taskId);
            }
          } else if (
            result.reason !== 'submission_unconfirmed' &&
            result.reason !== 'storage_unavailable'
          ) {
            recovery.remove(batch);
          }
          return result;
        }),
      )
      .finally(() => {
        inFlight.delete(key);
        changed();
      });
    const operation = { ready, request };
    inFlight.set(key, operation);
    changed();
    return operation;
  }

  function trySubmit(batch: CommitBatch, recovering = false) {
    if (!signal?.aborted && !resultFor(batch)) {
      const { ready, request } = submitBatch(
        batch,
        signal ?? new AbortController().signal,
        { recovering },
      );
      void request.catch(() => undefined);
      return ready.catch(() => undefined);
    }
  }

  return { results, inFlight, batchKey, resultFor, submitBatch, trySubmit };
}
