import { latestCommitTurn } from './memory-commit-history.js';
import {
  memoryCommitRecovery,
  memoryCommitCheckpoint,
  readRecoveredMemoryCommit,
  type CommitBatch,
  type CommitResult,
} from './memory-commit-recovery.js';
import type {
  VikingBotChatResult,
  VikingBotChatService,
  VikingBotChatState,
} from './types.js';

type Submit = NonNullable<VikingBotChatService['commitSession']>;
const idleCommitMs = 60 * 60 * 1000;

export function createAutoMemoryCommit({
  recoveryKey,
  submit,
  readTask,
  pendingWrites,
  getState,
  changed,
  accepted,
  resolveTask,
  signal,
  backendPersistsMessages,
}: {
  recoveryKey: string;
  submit: Submit;
  readTask?: VikingBotChatService['getSessionCommitTask'];
  pendingWrites: (id: string) => Promise<void>;
  getState: () => VikingBotChatState;
  changed: () => void;
  accepted?: (taskId: string) => void;
  resolveTask?: Parameters<typeof latestCommitTurn>[2];
  signal?: AbortSignal;
  backendPersistsMessages: boolean;
}) {
  const recovery = memoryCommitRecovery(recoveryKey);
  const results = new Map<string, CommitResult>();
  const inFlight = new Map<
    string,
    { ready: Promise<void>; request: Promise<CommitResult> }
  >();
  let idle: { key: string; timer: number } | undefined;
  let settledBatch: CommitBatch | undefined;

  const batchKey = (batch: CommitBatch) =>
    JSON.stringify([batch.id, batch.checkpoint]);
  const resultFor = (batch: CommitBatch) =>
    recovery.read(batch)?.result ?? results.get(batchKey(batch));

  function snapshot(): CommitBatch | undefined {
    const { sessionId: id, messages, streaming } = getState();
    const liveEventId =
      (streaming?.insertIndex ?? messages.length) >= messages.length
        ? streaming?.sourceEventId
        : undefined;
    const key = liveEventId
      ? JSON.stringify(['event', liveEventId])
      : memoryCommitCheckpoint(messages);
    return id && key ? { id, checkpoint: key } : undefined;
  }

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

  function canLeave(leaving: boolean) {
    const { messages, streaming, status, historyKey, responseComplete } =
      getState();
    const latest = latestCommitTurn(messages, streaming, resolveTask);
    // Existing loaded conversations may already have a server commit. Only local
    // activity schedules an automatic commit. Queued work is recovered separately.
    return (
      !(historyKey && responseComplete === undefined) &&
      !latest.memoryWritten &&
      !latest.memoryTask &&
      ((status === 'idle' && responseComplete !== false) ||
        (leaving && backendPersistsMessages && status === 'streaming'))
    );
  }

  function clearIdleTimer() {
    if (idle) {
      window.clearTimeout(idle.timer);
      idle = undefined;
    }
  }

  return {
    start(onPageHide: () => void) {
      const recover = () =>
        recovery.pending().forEach((batch) => trySubmit(batch, true));
      const unwatch = recovery.watch(changed);
      recover();
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('pageshow', recover);
      window.addEventListener('online', recover);
      return () => {
        clearIdleTimer();
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', recover);
        window.removeEventListener('online', recover);
        unwatch();
      };
    },
    updateIdleTimer() {
      const batch = canLeave(false) ? snapshot() : undefined;
      if (batch || settledBatch?.id !== getState().sessionId) {
        settledBatch = batch;
      }
      const key = batch && batchKey(batch);
      if (key === idle?.key) {
        return;
      }
      clearIdleTimer();
      if (batch && key && !resultFor(batch) && !inFlight.has(key)) {
        idle = {
          key,
          timer: window.setTimeout(() => {
            idle = undefined;
            trySubmit(batch);
          }, idleCommitMs),
        };
      }
    },
    leave(pageExit = false) {
      clearIdleTimer();
      const { sessionId, status, responseComplete } = getState();
      const batch = canLeave(true)
        ? snapshot()
        : (status === 'error' ||
              (responseComplete === false && status !== 'streaming') ||
              (!backendPersistsMessages && status === 'streaming')) &&
            settledBatch?.id === sessionId
          ? settledBatch
          : undefined;
      if (batch) {
        if (pageExit && backendPersistsMessages && !resultFor(batch)) {
          recovery.remember(batch);
        }
        return trySubmit(batch);
      }
    },
    submission() {
      const batch = snapshot();
      if (!batch) {
        return undefined;
      }
      const result = resultFor(batch);
      return result || inFlight.has(batchKey(batch)) ? { result } : undefined;
    },
    async retry(taskId: string, taskMissing = false) {
      const batch = snapshot();
      if (!batch) {
        return;
      }
      const requestSignal = signal ?? new AbortController().signal;
      await recovery.lock(batch.id, requestSignal, async () => {
        const result = resultFor(batch);
        if (result?.status !== 'accepted' || result.taskId !== taskId) {
          return;
        }
        if (taskMissing) {
          if (!readTask) {
            return;
          }
          const task = await readTask(batch.id, requestSignal);
          if (
            task?.id === taskId &&
            task.status !== 'completed' &&
            task.status !== 'failed' &&
            task.status !== 'cancelled'
          ) {
            return;
          }
          if (task && task.status !== 'failed' && task.status !== 'cancelled') {
            const restored =
              task.status === 'completed'
                ? { status: 'skipped' as const, reason: 'no_messages' }
                : { status: 'accepted' as const, taskId: task.id };
            if (!recovery.complete(batch, restored)) {
              results.set(batchKey(batch), restored);
            }
            if (restored.status === 'accepted') {
              accepted?.(restored.taskId);
            }
            changed();
            return;
          }
        }
        results.delete(batchKey(batch));
        recovery.remove(batch);
        changed();
      });
    },
    submit: ((_id, requestSignal, options = {}) => {
      const batch = snapshot();
      return batch
        ? submitBatch(batch, requestSignal, options).request
        : Promise.resolve({
            status: 'skipped' as const,
            reason: 'no_messages',
          });
    }) satisfies NonNullable<VikingBotChatResult['commitSession']>,
  };
}
