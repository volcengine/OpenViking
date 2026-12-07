import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import type { VikingBotChatService } from './types.js';
import { runWithMemoryCommitLock } from './memory-commit-lock.js';

export type CommitResult = Awaited<
  ReturnType<NonNullable<VikingBotChatService['commitSession']>>
>;

export interface CommitBatch {
  id: string;
  checkpoint: string;
}

interface RecoveryEntry extends CommitBatch {
  createdAt: number;
  result?: CommitResult;
}

const retentionMs = 7 * 24 * 60 * 60 * 1000;

export async function readRecoveredMemoryCommit(
  id: string,
  signal: AbortSignal,
  readTask?: VikingBotChatService['getSessionCommitTask'],
): Promise<CommitResult | { status: 'failed' }> {
  const task = await readTask?.(id, signal);
  signal.throwIfAborted();
  if (task?.status === 'completed') {
    return { status: 'skipped', reason: 'no_messages' };
  }
  if (task?.status === 'failed' || task?.status === 'cancelled') {
    return { status: 'failed' };
  }
  if (task) {
    return { status: 'accepted', taskId: task.id };
  }
  // An empty task list does not prove a POST was never accepted. A paused tab
  // may resume its request after a replacement acquired the IndexedDB lease.
  return { status: 'skipped', reason: 'submission_unconfirmed' };
}

export function memoryCommitCheckpoint(messages: readonly VikingBotMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (
      !message.clientError &&
      (message.role === 'user' || message.role === 'assistant')
    ) {
      if (message.sourceEventId) {
        return JSON.stringify(['event', message.sourceEventId]);
      }
      return JSON.stringify([
        message.turnId ?? message.id,
        message.role,
        message.createdAt ?? message.id,
      ]);
    }
  }
}

export function memoryCommitRecovery(scope: string) {
  const prefix = `openviking.console.memory-commit.v2:${encodeURIComponent(scope)}:`;
  const key = ({ id, checkpoint }: CommitBatch) =>
    `${prefix}${JSON.stringify([id, checkpoint])}`;
  const sessionAttemptKey = (id: string) =>
    `${prefix}${JSON.stringify([id])}:attempted`;

  function read(storageKey: string): RecoveryEntry | undefined {
    try {
      const value = window.localStorage.getItem(storageKey);
      if (!value) {
        return;
      }
      const entry = JSON.parse(value) as RecoveryEntry;
      if (
        typeof entry.id !== 'string' ||
        typeof entry.checkpoint !== 'string' ||
        typeof entry.createdAt !== 'number' ||
        (!storageKey.endsWith(':attempted') &&
          Date.now() - entry.createdAt > retentionMs)
      ) {
        window.localStorage.removeItem(storageKey);
        return;
      }
      return entry;
    } catch {
      return undefined;
    }
  }

  function write(
    batch: CommitBatch,
    storageKey: string,
    result?: CommitResult,
  ) {
    try {
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          ...batch,
          createdAt: Date.now(),
          result,
        } satisfies RecoveryEntry),
      );
      return true;
    } catch {
      return false;
    }
  }

  function clearAttempt(batch: CommitBatch) {
    const attemptKey = sessionAttemptKey(batch.id);
    if (read(attemptKey)?.checkpoint === batch.checkpoint) {
      window.localStorage.removeItem(attemptKey);
    }
    window.localStorage.removeItem(`${key(batch)}:attempted`);
  }

  return {
    read: (batch: CommitBatch) => read(`${key(batch)}:result`),
    remember: (batch: CommitBatch) => write(batch, `${key(batch)}:pending`),
    attempted: (batch: CommitBatch) => {
      const legacy = read(sessionAttemptKey(batch.id));
      return (
        read(`${key(batch)}:attempted`) ??
        (legacy?.checkpoint === batch.checkpoint ? legacy : undefined)
      );
    },
    abandonAttempt: (batch: CommitBatch) => {
      clearAttempt(batch);
      return true;
    },
    markAttempt: (batch: CommitBatch) =>
      write(batch, `${key(batch)}:attempted`),
    complete(batch: CommitBatch, result: CommitResult) {
      if (!write(batch, `${key(batch)}:result`, result)) {
        return false;
      }
      try {
        window.localStorage.removeItem(`${key(batch)}:pending`);
        clearAttempt(batch);
      } catch {
        // The persisted result still takes priority during recovery.
      }
      return true;
    },
    remove(batch: CommitBatch) {
      try {
        window.localStorage.removeItem(`${key(batch)}:pending`);
        clearAttempt(batch);
        window.localStorage.removeItem(`${key(batch)}:result`);
      } catch {
        // The in-memory registration can still be cleared for this instance.
      }
    },
    pending() {
      try {
        return Object.keys(window.localStorage)
          .filter((storageKey) => storageKey.startsWith(prefix))
          .map((storageKey) => ({ storageKey, entry: read(storageKey) }))
          .flatMap(({ storageKey, entry }) => {
            if (!storageKey.endsWith(':pending')) {
              return [];
            }
            if (entry && read(`${key(entry)}:result`)) {
              window.localStorage.removeItem(storageKey);
              return [];
            }
            return entry ? [entry] : [];
          });
      } catch {
        return [];
      }
    },
    watch(changed: () => void) {
      const listener = (event: StorageEvent) => {
        if (event.key === null || event.key.startsWith(prefix)) {
          changed();
        }
      };
      window.addEventListener('storage', listener);
      return () => window.removeEventListener('storage', listener);
    },
    lock: <T>(
      id: string,
      signal: AbortSignal,
      run: Parameters<typeof runWithMemoryCommitLock<T>>[2],
    ) => runWithMemoryCommitLock(`${prefix}session:${id}`, signal, run),
  };
}
