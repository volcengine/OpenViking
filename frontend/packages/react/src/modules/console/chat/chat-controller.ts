import { resetChatSession } from './chat-history.js';
import { createInterruptedReplyHistory } from './interrupted-reply-history.js';
import { closeChatLifetime, createPersistence } from './chat-persistence.js';
import { createChatRequests, type ChatRequests } from './chat-requests.js';
import { createAutoMemoryCommit } from './auto-memory-commit.js';
import type { AnalyticsReporter } from '../../../shared/analytics/reporter.js';
import { tagData, readData } from '../../../shared/monitoring/data.js';
import type { MonitoringBinding } from '../../../shared/monitoring/binding.js';
import type { MonitoringSpan } from '../../../shared/monitoring/trace/span.js';
import type { VikingBotDraft } from '../../../components/viking-bot/model.js';
import type { TaskReference } from '../../../shared/task-tracking/types.js';
import type {
  UseVikingBotChatOptions,
  VikingBotChatService,
  VikingBotChatState,
} from './types.js';

export function createChatController(
  service: VikingBotChatService,
  options: UseVikingBotChatOptions,
  parentSignal?: AbortSignal,
  analytics?: import('react').RefObject<AnalyticsReporter | undefined>,
  monitoring?: MonitoringBinding,
  nativeCommit?: VikingBotChatService['commitSession'],
  readTask?: VikingBotChatService['getSessionCommitTask'],
  trackMemoryTask?: (taskId: string) => void,
  resolveMemoryTask?: (taskId: string) => TaskReference | undefined,
) {
  const loadOnStart = options.enabled !== false && !options.initialMessages;
  let state: VikingBotChatState = {
    sessionId: options.sessionId,
    messages: options.initialMessages ?? [],
    status: loadOnStart && options.sessionId ? 'loading' : 'idle',
    isSubmitting: false,
  };
  const listeners = new Set<() => void>();
  let active = false;
  const requests: ChatRequests = {};
  let lifetime = new AbortController();
  const undelivered: VikingBotDraft[] = [];
  const reconcile = createInterruptedReplyHistory();
  const update = (
    patch: Partial<VikingBotChatState>,
    span?: MonitoringSpan,
  ) => {
    state = reconcile(state, patch);
    state = { ...state, memoryCommit: autoMemoryCommit?.submission() };
    if (span) {
      if ('messages' in patch) {
        tagData(monitoring, state.messages, [span]);
      }
      if ('streaming' in patch) {
        tagData(monitoring, state.streaming, [span]);
      }
    }
    if (active) {
      autoMemoryCommit?.updateIdleTimer();
    }
    listeners.forEach((listener) => listener());
  };
  const cancel = () => {
    requests.controller?.abort();
    requests.controller = undefined;
    requests.append = undefined;
    requests.commitAfterReply = undefined;
  };
  const signalFor = (controller: AbortController) =>
    AbortSignal.any([
      controller.signal,
      lifetime.signal,
      ...(parentSignal ? [parentSignal] : []),
    ]);
  const current = (controller: AbortController) =>
    active && requests.controller === controller;
  const persistence = createPersistence(service, {
    persist: options.persist,
    monitoring,
    signal: () => signalFor(new AbortController()),
    current: (id) => active && state.sessionId === id,
    failed: (error) => update({ persistenceError: error }),
  });
  const submitCommit = service.commitSession?.bind(service) ?? nativeCommit;
  const autoMemoryCommit =
    options.autoMemoryCommit && submitCommit
      ? createAutoMemoryCommit({
          ...options.autoMemoryCommit,
          submit: submitCommit,
          readTask,
          accepted: trackMemoryTask,
          resolveTask: resolveMemoryTask,
          pendingWrites: persistence.waitForWrites,
          getState: () => state,
          changed: () => {
            if (active) {
              update({});
            }
          },
          signal: parentSignal,
          backendPersistsMessages: !persistence.enabled,
        })
      : undefined;
  state = { ...state, memoryCommit: autoMemoryCommit?.submission() };
  const leaveConversation = (pageExit = false) => {
    if (!active || !autoMemoryCommit) {
      return;
    }
    const ready = autoMemoryCommit.leave(pageExit);
    if (state.status === 'streaming') {
      requests.controller?.abort();
    }
    return ready;
  };
  const { reload, send, abort, queueLeave } = createChatRequests({
    service,
    monitoring,
    analytics,
    requests,
    persistence,
    undelivered,
    getState: () => state,
    isActive: () => active,
    current,
    signalFor,
    update,
    leaveAfterReply: () => {
      void autoMemoryCommit?.leave();
    },
  });
  const selectSession = (sessionId?: string, skipAutoCommit = false) => {
    if (sessionId !== state.sessionId && !skipAutoCommit) {
      void leaveConversation();
    }
    cancel();
    undelivered.length = 0;
    update(resetChatSession(sessionId, active));
    if (sessionId) {
      void reload();
    }
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => state,
    monitoringOf: (snapshot: VikingBotChatState) =>
      readData(monitoring, [snapshot.streaming, snapshot.messages])[0],
    start() {
      active = options.enabled !== false;
      lifetime = new AbortController();
      const stopAutoCommit =
        active &&
        autoMemoryCommit?.start(() => {
          void leaveConversation(true);
        });
      if (active) autoMemoryCommit?.updateIdleTimer();
      if (loadOnStart) {
        void reload();
      }
      return () => {
        const leavingWrites = leaveConversation(true);
        if (stopAutoCommit) {
          stopAutoCommit();
        }
        active = false;
        cancel();
        closeChatLifetime(
          lifetime,
          Boolean(autoMemoryCommit && persistence.enabled),
          leavingWrites ?? persistence.pending,
        );
      };
    },
    send,
    reload,
    commitSession: persistence.commit(
      autoMemoryCommit?.submit ?? submitCommit,
      () => (active ? state : undefined),
    ),
    abort,
    selectSession: (id: string) => selectSession(id),
    retryMemoryCommit:
      autoMemoryCommit &&
      ((taskId: string, taskMissing?: boolean) =>
        autoMemoryCommit.retry(taskId, taskMissing)),
    refreshMemoryCommit:
      autoMemoryCommit && (() => autoMemoryCommit.updateIdleTimer()),
    reset: (settings?: { skipAutoCommit?: boolean }) =>
      selectSession(undefined, settings?.skipAutoCommit),
    leaveConversation: autoMemoryCommit ? queueLeave : undefined,
    setMessages: (messages: VikingBotChatState['messages']) => {
      if (!requests.controller) {
        undelivered.length = 0;
        update({ messages });
      }
    },
  };
}
