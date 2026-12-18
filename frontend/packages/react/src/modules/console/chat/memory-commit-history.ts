import { useEffect, useState } from 'react';
import {
  isTaskTerminal,
  type TaskReference,
  type TrackedTask,
} from '../../../shared/task-tracking/types.js';
import type { VikingBotChatResult } from './types.js';

export interface Submission {
  messageId: string;
  status: 'pending' | 'submitted' | 'success';
  taskKey?: string;
}

export { latestCommitTurn } from './latest-memory-commit-turn.js';

export function useMemoryCommitHistory(
  chat: VikingBotChatResult,
  owner: object,
  messageId: string | undefined,
  track: (task: TaskReference) => string,
  hasSubmission: boolean,
  tasks: readonly TrackedTask[],
  missingPreferredTaskId?: string,
) {
  const { sessionId, signal, getSessionCommitTask } = chat;
  const historyKey =
    chat.responseComplete === undefined ? chat.historyKey : undefined;
  const [restored, setRestored] = useState<{
    owner: typeof owner;
    lookupKey: object | string;
    messageId: string;
    sessionId: string;
    missingTaskId?: string;
    submission?: Submission;
  }>();
  const scoped =
    restored?.owner === owner &&
    restored.sessionId === sessionId &&
    restored.messageId === messageId &&
    restored.lookupKey === (historyKey ?? messageId)
      ? restored
      : undefined;
  const missingHistoryTask = tasks.find(
    (task) =>
      task.key === scoped?.submission?.taskKey &&
      task.queryError?.code === 'not-found',
  );
  const missingTaskId =
    missingPreferredTaskId ??
    (!hasSubmission
      ? (missingHistoryTask?.id ?? scoped?.missingTaskId)
      : undefined);
  const lookupKey = historyKey ?? (missingTaskId ? messageId : undefined);
  const shouldRestore = Boolean(
    lookupKey &&
    messageId &&
    getSessionCommitTask &&
    (!hasSubmission || missingTaskId),
  );
  const historyState =
    scoped?.missingTaskId === missingTaskId ? scoped : undefined;
  // History loading supplies message data. Commit state needs a separate lookup
  // for the eligible reply after Console applies its display and cache rules.
  // History can load on mount without a selection event. Abort the lookup when
  // the target reply, history scope, or component goes away.
  useEffect(() => {
    if (
      !shouldRestore ||
      !lookupKey ||
      !messageId ||
      !sessionId ||
      !getSessionCommitTask
    ) {
      return;
    }
    const request = new AbortController();
    const restoreSignal = signal
      ? AbortSignal.any([request.signal, signal])
      : request.signal;
    let timer: number | undefined;
    const refresh = async () => {
      if (restoreSignal.aborted) {
        return;
      }
      let submission: Submission | undefined;
      let recheck = false;
      try {
        const task = await getSessionCommitTask(sessionId, restoreSignal);
        if (restoreSignal.aborted) {
          return;
        }
        if (task?.status === 'completed') {
          submission = { messageId, status: 'success' };
        } else if (task && !isTaskTerminal(task.status)) {
          recheck = task.id === missingTaskId;
          submission = {
            messageId,
            status: 'submitted',
            taskKey: track({ ...task, kind: 'memory' }),
          };
        }
      } catch {
        if (missingTaskId) {
          submission = { messageId, status: 'submitted' };
          recheck = true;
        }
      }
      if (!restoreSignal.aborted) {
        setRestored({
          owner,
          lookupKey,
          messageId,
          sessionId,
          missingTaskId,
          submission,
        });
        if (recheck) {
          timer = window.setTimeout(() => void refresh(), 5000);
        }
      }
    };
    void refresh();
    return () => {
      request.abort();
      window.clearTimeout(timer);
    };
  }, [
    shouldRestore,
    lookupKey,
    messageId,
    sessionId,
    getSessionCommitTask,
    signal,
    owner,
    track,
    missingTaskId,
  ]);
  const restoring = shouldRestore && !historyState;
  return { restoring, submission: historyState?.submission };
}
