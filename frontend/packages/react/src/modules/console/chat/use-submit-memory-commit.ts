import {
  createElement,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { isAbortError } from '../../../client/response.js';
import { Button } from '@arco-design/web-react';
import type { Locale } from '../../../shared/locale.js';
import { Notification } from '../../../shared/primitives/notification/notification.js';
import type { NotificationItem } from '../../../shared/primitives/notification/types.js';
import type {
  TaskReference,
  TaskSnapshot,
} from '../../../shared/task-tracking/types.js';
import { resolveConsoleLocale } from '../labels.js';
import type { Submission } from './memory-commit-history.js';
import type { VikingBotChatResult } from './types.js';

interface MemoryCommitOwner {
  commit?: VikingBotChatResult['commitSession'];
  track: (reference: TaskReference) => string;
  requests: Map<string, AbortController>;
}

export interface MemoryCommitSubmissions {
  owner: MemoryCommitOwner;
  bySession: Map<string, Submission>;
}

export function useSubmitMemoryCommit({
  chat,
  owner,
  sessionId,
  messageId,
  restoring,
  busy,
  actionStatus,
  automaticTaskId,
  automaticTask,
  locale,
  setSubmissions,
}: {
  chat: VikingBotChatResult;
  owner: MemoryCommitOwner;
  sessionId?: string;
  messageId?: string;
  restoring: boolean;
  busy: boolean;
  actionStatus: Submission['status'] | 'idle';
  automaticTaskId?: string;
  automaticTask?: Pick<TaskSnapshot, 'status'>;
  locale: Locale;
  setSubmissions: Dispatch<SetStateAction<MemoryCommitSubmissions | undefined>>;
}) {
  const [notices, setNotices] = useState<NotificationItem[]>([]);
  const noticeSeq = useRef(0);
  const removeNotice = useCallback((id: string) => {
    setNotices((previous) => previous.filter((item) => item.id !== id));
  }, []);
  const pushNotice = useCallback(
    (item: Omit<NotificationItem, 'id'> & { id?: string }) => {
      const id = item.id ?? `memory-commit-notice-${++noticeSeq.current}`;
      const nextItem: NotificationItem = { ...item, id };
      setNotices((previous) => [
        ...previous.filter((existing) => existing.id !== id),
        nextItem,
      ]);
    },
    [],
  );
  const feedback = useMemo(
    () =>
      notices.length > 0
        ? createElement(Notification, {
            locale,
            notices,
            onRemove: removeNotice,
          })
        : null,
    [locale, notices, removeNotice],
  );
  const notificationScope = useId();
  const copy = resolveConsoleLocale().memoryCommit;
  const currentCopy = useRef(copy);
  currentCopy.current = copy;
  const retry = useRef(
    (_owner: typeof owner, _session: string, _message: string) => {},
  );
  retry.current = (confirmedOwner, confirmedSession, message) => {
    if (confirmedOwner === owner && confirmedSession === sessionId) {
      run(message, true);
    }
  };

  function run(message: string, retryUnconfirmed = false) {
    const submit = owner.commit;
    if (
      !submit ||
      !sessionId ||
      message !== messageId ||
      restoring ||
      busy ||
      actionStatus === 'success'
    ) {
      return;
    }
    if (owner.requests.has(sessionId)) {
      return;
    }
    const request = new AbortController();
    owner.requests.set(sessionId, request);
    const signal = chat.signal
      ? AbortSignal.any([request.signal, chat.signal])
      : request.signal;
    const update = (next?: Submission) =>
      setSubmissions((previous) => {
        const bySession = new Map(
          previous?.owner === owner ? previous.bySession : undefined,
        );
        if (next) {
          bySession.set(sessionId, next);
        } else {
          bySession.delete(sessionId);
        }
        return { owner, bySession };
      });
    update({ messageId: message, status: 'pending' });
    void (async () => {
      try {
        if (
          automaticTaskId &&
          (automaticTask?.status === 'failed' ||
            automaticTask?.status === 'cancelled')
        ) {
          await chat.retryMemoryCommit?.(automaticTaskId);
        }
        const result = await submit(sessionId, signal, { retryUnconfirmed });
        if (signal.aborted) {
          return;
        }
        if (result.status === 'skipped') {
          const empty = result.reason === 'no_messages';
          update(empty ? { messageId: message, status: 'success' } : undefined);
          const labels = currentCopy.current;
          if (result.reason === 'submission_unconfirmed') {
            const noticeId = `memory-commit-${notificationScope}-${sessionId}`;
            pushNotice({
              id: noticeId,
              type: 'info',
              content: labels.unconfirmed,
              duration: 0,
              btn: createElement(
                Button,
                {
                  size: 'small',
                  onClick: () => {
                    removeNotice(noticeId);
                    retry.current(owner, sessionId, message);
                  },
                },
                labels.retryUnconfirmed,
              ),
            });
          } else {
            pushNotice({
              type: 'info',
              content:
                result.reason === 'storage_unavailable'
                  ? labels.storageUnavailable
                  : empty
                    ? labels.empty
                    : labels.skipped,
            });
          }
        } else {
          if (typeof result.taskId !== 'string' || !result.taskId.trim()) {
            throw new Error('Invalid session commit task ID');
          }
          const taskKey = owner.track({ id: result.taskId, kind: 'memory' });
          update({ messageId: message, status: 'submitted', taskKey });
        }
      } catch (error) {
        if (signal.aborted) return;
        update();
        if (!isAbortError(error)) {
          pushNotice({
            type: 'error',
            title: currentCopy.current.failed,
            content: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        if (owner.requests.get(sessionId) === request)
          owner.requests.delete(sessionId);
      }
    })();
  }

  return { run, feedback };
}
