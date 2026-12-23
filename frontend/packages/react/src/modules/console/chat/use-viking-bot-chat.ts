import { useMonitoringBinding } from '../../../shared/monitoring/context.js';
import { tagData, readData } from '../../../shared/monitoring/data.js';
import { useAnalyticsRef } from '../../../shared/analytics/context.js';
import { useTaskTracking } from '../../../shared/task-tracking/context.js';
import { projectBotTasks, submittedBotTasks } from './task-messages.js';
import { latestCommitTurn } from './memory-commit-history.js';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { createChatController } from './chat-controller.js';
import { useBotService } from './use-service.js';
import { useI18nRevision, useLocale } from '../../../shared/locale-context.js';
import { localizeBotError } from './errors.js';
import { presentVikingBotMessage } from './viking-bot-message.js';
import type { UseVikingBotChatOptions, VikingBotChatResult } from './types.js';

const emptyInitialMessages = Object.freeze([]);

/** Headless chat with instance-owned requests; output feeds VikingBot directly. */
export function useVikingBotChat(
  options: UseVikingBotChatOptions = {},
): VikingBotChatResult {
  const monitoring = useMonitoringBinding();
  const analytics = useAnalyticsRef();
  const { service: native, signal, hasProvider } = useBotService(options);
  const getSessionCommitTask = useMemo(() => {
    const service = options.service ?? native;
    if (service.getSessionCommitTask) {
      return service.getSessionCommitTask.bind(service);
    }
    return hasProvider && !service.commitSession
      ? native.getSessionCommitTask
      : undefined;
  }, [options.service, native, hasProvider]);
  const locale = useLocale();
  const copyRevision = useI18nRevision();
  const { track, tasks, source, tracker } = useTaskTracking(options);
  const {
    service = native,
    sessionId,
    enabled,
    initialMessages: seed,
    persistenceDisabled,
    scopeKey,
  } = options;
  // An explicit empty history skips loading, unlike an omitted history.
  const initialMessages = seed?.length === 0 ? emptyInitialMessages : seed;
  const recoveryKey = options.autoMemoryCommit?.recoveryKey;
  const controller = useMemo(() => {
    return createChatController(
      service,
      {
        sessionId,
        enabled,
        initialMessages,
        persistenceDisabled,
        scopeKey,
        autoMemoryCommit: recoveryKey ? { recoveryKey } : undefined,
      },
      signal,
      analytics,
      monitoring,
      hasProvider ? native.commitSession : undefined,
      getSessionCommitTask,
      (id) => {
        track({ id, kind: 'memory' }, undefined, 'memory-commit');
      },
      (id) =>
        tracker
          .getSnapshot()
          .find((task) => task.key === `${source.key}:${id}`),
    );
  }, [
    native,
    service,
    sessionId,
    enabled,
    initialMessages,
    persistenceDisabled,
    signal,
    scopeKey,
    recoveryKey,
    analytics,
    monitoring,
    hasProvider,
    getSessionCommitTask,
    track,
    tracker,
    source.key,
  ]);
  // Effect necessity: history requests and live Bot streams belong to this
  // session/identity. Events cannot observe navigation or unmount; cleanup aborts
  // the old owner and prevents late responses from updating its replacement.
  useEffect(() => controller.start(), [controller]);
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
  );
  // Effect necessity: register tasks from the external chat controller's stream
  // and history events, which also arrive without a user submission here.
  // Subscribe directly rather than mirror React message state; cleanup detaches
  // the old controller, and useTaskTracking releases/aborts its query source.
  useEffect(() => {
    if (enabled === false) {
      return;
    }
    const register = () => {
      const current = controller.getSnapshot();
      const memoryCommit = current.memoryCommit?.result;
      if (memoryCommit?.status === 'accepted') {
        track(
          { id: memoryCommit.taskId, kind: 'memory' },
          undefined,
          'memory-commit',
        );
      }
      for (const task of submittedBotTasks(
        current.messages,
        current.streaming,
      )) {
        track(
          task,
          controller.monitoringOf(current)?.node.stage === 'console-chat-reply'
            ? controller.monitoringOf(current)
            : undefined,
        );
      }
    };
    register();
    return controller.subscribe(register);
  }, [controller, track, enabled]);
  const projected = useMemo(
    () => projectBotTasks(state.messages, state.streaming, tasks, source.key),
    [state.messages, state.streaming, tasks, source],
  );
  const accepted = state.memoryCommit?.result;
  const acceptedId =
    accepted?.status === 'accepted' ? accepted.taskId : undefined;
  const acceptedTask = tasks.find(
    (task) => task.key === `${source.key}:${acceptedId}`,
  );
  const acceptedStatus = acceptedTask?.status;
  const acceptedError = acceptedTask?.queryError;
  const toolTaskId = latestCommitTurn(state.messages, state.streaming)
    .memoryTask?.id;
  const toolTaskStatus = tasks.find(
    (task) => task.key === `${source.key}:${toolTaskId}`,
  )?.status;
  // The polling result can arrive without a button or any further chat events.
  // Release a failed batch so the next automatic trigger can submit it again.
  useEffect(() => {
    const missing = acceptedError?.code === 'not-found';
    if (
      acceptedId &&
      (missing || acceptedStatus === 'failed' || acceptedStatus === 'cancelled')
    ) {
      void controller
        .retryMemoryCommit?.(acceptedId, missing)
        .catch(() => undefined);
    }
  }, [acceptedId, acceptedStatus, acceptedError, controller]);
  // Task polling updates the external tracker without a chat event. Re-evaluate
  // the idle timer when that result changes; the controller owns timer cleanup.
  useEffect(() => {
    if (toolTaskId && toolTaskStatus) {
      controller.refreshMemoryCommit?.();
    }
  }, [controller, toolTaskId, toolTaskStatus]);
  const error = useMemo(() => {
    void locale;
    void copyRevision;
    return localizeBotError(state.error);
  }, [state.error, locale, copyRevision]);
  const messages = useMemo(() => {
    void locale;
    void copyRevision;
    return projected.messages.map((message) => {
      if (!message.clientError) {
        return presentVikingBotMessage(message);
      }
      const clientError =
        message.clientError === state.error
          ? error!
          : localizeBotError(message.clientError)!;
      return {
        ...message,
        clientError,
        parts: [{ type: 'text' as const, text: clientError.message }],
      };
    });
  }, [projected.messages, state.error, error, locale, copyRevision]);
  tagData(monitoring, messages, readData(monitoring, [state.messages]));
  tagData(
    monitoring,
    projected.streaming,
    readData(monitoring, [state.streaming]),
  );
  return {
    ...state,
    ...projected,
    signal,
    messages,
    canInterrupt: Boolean(service.interrupt),
    canSteer: Boolean(service.steer),
    commitSession: controller.commitSession,
    getSessionCommitTask,
    retryMemoryCommit: controller.retryMemoryCommit,
    error,
    send: controller.send,
    abort: controller.abort,
    reset: controller.reset,
    leaveConversation: controller.leaveConversation,
    reload: controller.reload,
    setMessages: controller.setMessages,
    selectSession: controller.selectSession,
  };
}
