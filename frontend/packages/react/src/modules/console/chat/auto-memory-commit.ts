import { latestCommitTurn } from './memory-commit-history.js';
import { createMemoryCommitSubmission } from './memory-commit-submission.js';
import {
  memoryCommitRecovery,
  memoryCommitCheckpoint,
  type CommitBatch,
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
  const { results, inFlight, batchKey, resultFor, submitBatch, trySubmit } =
    createMemoryCommitSubmission({
      recovery,
      submit,
      readTask,
      pendingWrites,
      signal,
      changed,
      accepted,
    });
  let idle: { key: string; timer: number } | undefined;
  let settledBatch: CommitBatch | undefined;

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
        recovery.pending().forEach((batch) => {
          void trySubmit(batch, true);
        });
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
    updateIdleTimer(this: void) {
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
            void trySubmit(batch);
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
    async retry(this: void, taskId: string, taskMissing = false) {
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
