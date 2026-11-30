import { useEffect, useState } from 'react';
import type {
  VikingBotMessage,
  VikingBotStreamingState,
} from '../../../components/viking-bot/model.js';
import {
  isTaskTerminal,
  type TaskReference,
  type TrackedTask,
} from '../../../shared/task-tracking/types.js';
import type { VikingBotChatResult } from './types.js';
import { readVikingBotMemoryWriteResult } from './memory-write-result.js';
import { botPartTasks } from './task-messages.js';

export interface Submission {
  messageId: string;
  status: 'pending' | 'submitted' | 'success';
  taskKey?: string;
}

export function latestCommitTurn(
  messages: readonly VikingBotMessage[],
  streaming?: VikingBotStreamingState,
  resolveTask?: (id: string) => TaskReference | undefined,
) {
  const insertAt = streaming?.insertIndex ?? messages.length;
  const timeline: readonly VikingBotMessage[] = streaming
    ? [
        ...messages.slice(0, insertAt),
        { id: '', role: 'assistant', parts: streaming.parts, streaming: true },
        ...messages.slice(insertAt),
      ]
    : messages;
  let latest: string | undefined;
  let interrupted = false;
  let memoryWritten = false;
  let memoryTask: TaskReference | undefined;
  for (let index = timeline.length - 1; index >= 0; index--) {
    const message = timeline[index]!;
    if (message.role === 'user') {
      break;
    }
    if (!latest && message.role === 'assistant' && message.interrupted) {
      interrupted = true;
    }
    for (const part of message.parts) {
      if (part.type !== 'tool' && part.type !== 'tool_result') {
        continue;
      }
      if (part.type === 'tool' ? part.status === 'error' : part.isError) {
        continue;
      }
      const evidence = readVikingBotMemoryWriteResult({
        name: part.name,
        path: part.type === 'tool' ? part.endpoint?.path : undefined,
        output: part.output,
      });
      const tasks = evidence.failed
        ? []
        : botPartTasks(part).map((task) => resolveTask?.(task.id) ?? task);
      memoryWritten ||=
        (part.type === 'tool' && Boolean(part.memoryWritten)) ||
        evidence.written ||
        tasks.some(
          (task) => task.kind === 'memory' && task.status === 'completed',
        );
      memoryTask ??= tasks.find(
        (task) => task.kind === 'memory' && !isTaskTerminal(task.status),
      );
    }
    if (
      latest === undefined &&
      !interrupted &&
      message.role === 'assistant' &&
      !message.streaming &&
      !message.clientError &&
      message.parts.some((part) => part.type === 'text' && part.text.trim())
    ) {
      latest = message.id;
    }
  }
  return { id: latest, memoryWritten, memoryTask };
}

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
