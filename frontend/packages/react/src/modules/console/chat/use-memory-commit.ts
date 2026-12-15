import {
  useSubmitMemoryCommit,
  type MemoryCommitSubmissions,
} from './use-submit-memory-commit.js';
import { useEffect, useMemo, useState } from 'react';
import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import { useMonitoringBinding } from '../../../shared/monitoring/context.js';
import { readData, tagData } from '../../../shared/monitoring/data.js';
import { useTaskTracking } from '../../../shared/task-tracking/context.js';
import { isTaskTerminal } from '../../../shared/task-tracking/types.js';
import type { UseVikingBotChatOptions, VikingBotChatResult } from './types.js';
import {
  memoryCommitAction,
  memoryCommitActionKey,
} from './memory-commit-action.js';

import {
  latestCommitTurn,
  useMemoryCommitHistory,
  type Submission,
} from './memory-commit-history.js';

export function useMemoryCommit({
  chat,
  messages,
  enabled,
  switching,
  options,
  hasHostActions,
}: {
  chat: VikingBotChatResult;
  messages: readonly VikingBotMessage[];
  hasHostActions?: boolean;
  enabled: boolean;
  switching: boolean;
  options: UseVikingBotChatOptions;
}) {
  const monitoring = useMonitoringBinding();
  const commit = enabled ? chat.commitSession : undefined;
  const { sessionId } = chat;
  const { tasks, track, source } = useTaskTracking({
    ...options,
    origin: 'memory-commit',
  });
  const owner = useMemo(
    () => ({ commit, track, requests: new Map<string, AbortController>() }),
    [commit, track],
  );
  const [submissions, setSubmissions] = useState<MemoryCommitSubmissions>();
  // The requests belong to the current client and identity. Cleanup aborts
  // their waits on owner replacement or unmount, which submit handlers cannot observe.
  useEffect(
    () => () => {
      owner.requests.forEach((request) => request.abort());
      owner.requests.clear();
    },
    [owner],
  );
  const submission =
    submissions?.owner === owner && sessionId
      ? submissions.bySession.get(sessionId)
      : undefined;
  const target =
    commit &&
    sessionId &&
    !switching &&
    chat.status === 'idle' &&
    chat.responseComplete !== false &&
    !chat.signal?.aborted
      ? latestCommitTurn(messages)
      : undefined;
  const messageId = target?.id;
  const matchingSubmission =
    submission?.messageId === messageId ? submission : undefined;
  const automatic = chat.memoryCommit;
  const automaticTaskId =
    automatic?.result?.status === 'accepted'
      ? automatic.result.taskId
      : undefined;
  const automaticTask = tasks.find(
    (task) => task.key === `${source.key}:${automaticTaskId}`,
  );
  const toolTaskId = target?.memoryTask?.id;
  const automaticSubmission: Submission | undefined =
    automatic && messageId
      ? {
          messageId,
          status: automaticTaskId
            ? 'submitted'
            : automatic.result
              ? 'success'
              : 'pending',
          taskKey: automaticTaskId
            ? `${source.key}:${automaticTaskId}`
            : undefined,
        }
      : undefined;
  const toolSubmission: Submission | undefined =
    toolTaskId && messageId
      ? {
          messageId,
          status: 'submitted',
          taskKey: `${source.key}:${toolTaskId}`,
        }
      : undefined;
  const preferred = automaticSubmission ?? matchingSubmission ?? toolSubmission;
  const preferredTask = tasks.find((task) => task.key === preferred?.taskKey);
  const missingTaskId =
    preferredTask?.queryError?.code === 'not-found'
      ? preferredTask.id
      : undefined;
  const history = useMemoryCommitHistory(
    chat,
    owner,
    messageId,
    track,
    Boolean(preferred || target?.memoryWritten),
    tasks,
    missingTaskId,
  );
  const { restoring } = history;
  const currentSubmission = missingTaskId
    ? history.submission
    : (preferred ?? history.submission);
  const task = currentSubmission?.taskKey
    ? tasks.find((item) => item.key === currentSubmission.taskKey)
    : undefined;
  const awaitingRequest = Boolean(sessionId && owner.requests.has(sessionId));
  const status: 'idle' | Submission['status'] =
    task?.status === 'completed'
      ? 'success'
      : isTaskTerminal(task?.status)
        ? 'idle'
        : awaitingRequest
          ? 'pending'
          : (currentSubmission?.status ?? 'idle');
  const busy = status === 'pending' || status === 'submitted';
  const actionStatus = target?.memoryWritten
    ? 'success'
    : busy || currentSubmission?.messageId === messageId
      ? status
      : 'idle';

  const { run, feedback } = useSubmitMemoryCommit({
    chat,
    owner,
    sessionId,
    messageId,
    restoring,
    busy,
    actionStatus,
    automaticTaskId,
    automaticTask,

    setSubmissions,
  });

  const action = memoryCommitAction(actionStatus);
  const projected = useMemo(() => {
    if (
      (!messageId || restoring) &&
      (hasHostActions ||
        !messages.some((item) => item.action || item.actions?.length))
    )
      return messages;
    return messages.map((message) => {
      const target = messageId && !restoring && message.id === messageId;
      if (!target && (hasHostActions || (!message.action && !message.actions)))
        return message;
      const actions = hasHostActions
        ? (message.actions ??
          (message.action
            ? [{ messageId: message.id, action: message.action }]
            : []))
        : [];
      return {
        ...message,
        action: undefined,
        actions: target
          ? [...actions, { messageId: message.id, action }]
          : actions,
      };
    });
  }, [messageId, restoring, messages, action, hasHostActions]);
  tagData(monitoring, projected, readData(monitoring, [messages]));
  return {
    messages: projected,
    onMessageAction: (message: string, key: string) => {
      if (key !== memoryCommitActionKey || !messageId) {
        return false;
      }
      run(message);
      return true;
    },
    feedback,
  };
}
