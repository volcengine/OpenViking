import { asBotError as asError } from './errors.js';
import { loadHistory } from './chat-history.js';
import { createInterruptedReplyHistory } from './interrupted-reply-history.js';
import { createPersistence } from './chat-persistence.js';
import { createAutoMemoryCommit } from './auto-memory-commit.js';
import type { AnalyticsReporter } from '../../../shared/analytics/reporter.js';
import { tagData, readData } from '../../../shared/monitoring/data.js';
import type { MonitoringBinding } from '../../../shared/monitoring/binding.js';
import type { MonitoringSpan } from '../../../shared/monitoring/trace/span.js';
import { observeReply } from './reply-monitoring.js';
import type { VikingBotDraft } from '../../../components/viking-bot/model.js';
import { steerInput } from './steer-input.js';
import type { AppendInput } from './chat-timeline.js';
import type { TaskReference } from '../../../shared/task-tracking/types.js';
import { runChat } from './chat-run.js';
import type {
  UseVikingBotChatOptions,
  VikingBotChatResult,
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
  let request: AbortController | undefined;
  let commitAfterReply: AbortController | undefined;
  let appendInput: AppendInput | undefined;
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
    request?.abort();
    request = undefined;
    appendInput = undefined;
    commitAfterReply = undefined;
  };
  const signalFor = (controller: AbortController) =>
    AbortSignal.any([
      controller.signal,
      lifetime.signal,
      ...(parentSignal ? [parentSignal] : []),
    ]);
  const current = (controller: AbortController) =>
    active && request === controller;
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
  const leaveConversation = (pageExit = false) => {
    if (!active || !autoMemoryCommit) {
      return;
    }
    const ready = autoMemoryCommit.leave(pageExit);
    if (state.status === 'streaming') {
      request?.abort();
    }
    return ready;
  };
  const reload = async () => {
    if (!active || !state.sessionId || request) {
      return;
    }
    const { sessionId } = state;
    const controller = new AbortController();
    request = controller;
    try {
      await loadHistory({
        service,
        monitoring,
        sessionId,
        signal: signalFor(controller),
        pending: persistence.pending,
        current: () => current(controller),
        update,
      });
    } finally {
      if (current(controller)) {
        request = undefined;
      }
    }
  };
  const send: VikingBotChatResult['send'] = async (input, onDelivered) => {
    const draft =
      typeof input === 'string' ? { text: input, attachments: [] } : input;
    const hasInput =
      draft.text.trim() || draft.attachments.length || draft.references?.length;
    if (!active || !hasInput) {
      return false;
    }
    if (request) {
      const controller = request;
      return steerInput({
        service,
        sessionId: state.sessionId,
        draft,
        append: appendInput,
        signal: signalFor(controller),
        current: () => current(controller),
        update,
        submitting: state.isSubmitting,
      });
    }
    const controller = new AbortController();
    request = controller;
    const reply = observeReply(monitoring, service, signalFor(controller));
    try {
      return await runChat({
        service: reply?.service ?? service,
        monitoring: reply,
        analytics,
        state,
        draft,
        onDelivered,
        undelivered,
        signal: signalFor(controller),
        current: () => current(controller),
        update: (patch) => update(patch, reply?.span),
        save: (id, messages) => persistence.save(id, messages, reply?.span),
        attach: (append) => {
          appendInput = append;
        },
      });
    } finally {
      reply?.cancel();
      if (current(controller)) {
        request = undefined;
        appendInput = undefined;
        if (commitAfterReply === controller) {
          commitAfterReply = undefined;
          autoMemoryCommit?.leave();
        }
      }
    }
  };
  const selectSession = (sessionId?: string, skipAutoCommit = false) => {
    if (sessionId !== state.sessionId && !skipAutoCommit) {
      leaveConversation();
    }
    cancel();
    undelivered.length = 0;
    update({
      sessionId,
      responseComplete: undefined,
      restoredResponseComplete: undefined,
      messages: [],
      streaming: undefined,
      status: active && sessionId ? 'loading' : 'idle',
      isSubmitting: false,
      error: undefined,
      persistenceError: undefined,
    });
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
        active && autoMemoryCommit?.start(() => leaveConversation(true));
      if (active) {
        update({});
      }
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
        const leavingLifetime = lifetime;
        if (autoMemoryCommit && persistence.enabled) {
          // The queued saves on this scope may finish after the UI unmounts.
          // The provider signal still cancels writes when the identity changes.
          void (leavingWrites ?? persistence.pending).finally(() =>
            leavingLifetime.abort(),
          );
        } else {
          leavingLifetime.abort();
        }
      };
    },
    send,
    reload,
    commitSession: persistence.commit(
      autoMemoryCommit?.submit ?? submitCommit,
      () => (active ? state : undefined),
    ),
    abort: async () => {
      const controller = request;
      const id = state.sessionId;
      if (!controller) {
        return;
      }
      try {
        if (id && service.interrupt && state.status === 'streaming') {
          await service.interrupt(id, signalFor(controller));
        }
      } catch (error) {
        if (current(controller)) {
          update({ error: asError(error) });
        }
      } finally {
        if (current(controller)) {
          controller.abort();
        }
      }
    },
    selectSession: (id: string) => selectSession(id),
    retryMemoryCommit: autoMemoryCommit?.retry,
    refreshMemoryCommit: autoMemoryCommit?.updateIdleTimer,
    reset: (settings?: { skipAutoCommit?: boolean }) =>
      selectSession(undefined, settings?.skipAutoCommit),
    leaveConversation: autoMemoryCommit
      ? () => {
          if (request && state.status === 'streaming') {
            commitAfterReply = request;
          } else {
            autoMemoryCommit.leave();
          }
        }
      : undefined,
    setMessages: (messages: VikingBotChatState['messages']) => {
      if (!request) {
        undelivered.length = 0;
        update({ messages });
      }
    },
  };
}
