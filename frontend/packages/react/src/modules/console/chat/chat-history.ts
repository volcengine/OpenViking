import type { MonitoringBinding } from '../../../shared/monitoring/binding.js';
import type { MonitoringSpan } from '../../../shared/monitoring/trace/span.js';
import { workflowForBinding } from '../../../shared/monitoring/workflow.js';
import {
  scopeService,
  isNativeService,
} from '../../../shared/monitoring/service.js';
import type { VikingBotChatService, VikingBotChatState } from './types.js';

export async function loadHistory(options: {
  service: VikingBotChatService;
  monitoring?: MonitoringBinding;
  sessionId: string;
  signal: AbortSignal;
  pending: Promise<void>;
  current: () => boolean;
  update: (patch: Partial<VikingBotChatState>, span?: MonitoringSpan) => void;
}) {
  const { service, monitoring, signal, sessionId, current, update } = options;
  if (!service.loadMessages && !service.watchMessages) {
    if (current()) update({ status: 'idle' });
    return;
  }
  const operation = workflowForBinding(
    monitoring,
    'console_session_history_load',
    signal,
  );
  update({
    status: 'loading',
    historyKey: {},
    responseComplete: undefined,
    restoredResponseComplete: undefined,
    error: undefined,
  });
  try {
    await options.pending;
    signal.throwIfAborted();
    const scoped = scopeService(service, operation?.span);
    const apply = (
      patch: Pick<
        VikingBotChatState,
        'messages' | 'status' | 'responseComplete' | 'restoredResponseComplete'
      >,
    ) => {
      signal.throwIfAborted();
      if (!current()) {
        return false;
      }
      update(patch, operation?.span);
      if (patch.status === 'idle') {
        operation?.ready({ messageCount: patch.messages.length });
      }
      return true;
    };
    if (scoped.watchMessages) {
      for await (const snapshot of scoped.watchMessages(sessionId, signal)) {
        if (!apply(snapshot)) {
          return;
        }
      }
    } else if (scoped.loadMessages) {
      const messages = await scoped.loadMessages(sessionId, signal);
      // Persisted messages do not prove that the generating stream completed normally.
      apply({ messages, status: 'idle', responseComplete: undefined });
    }
  } catch (error) {
    operation?.fail(
      error,
      isNativeService(service) ? 'protocol' : 'host-service',
      signal,
    );
    if (current()) {
      update({
        status: signal.aborted ? 'idle' : 'error',
        error: signal.aborted
          ? undefined
          : error instanceof Error
            ? error
            : new Error(String(error)),
      });
    }
  }
}

export function resetChatSession(
  sessionId: string | undefined,
  active: boolean,
): Partial<VikingBotChatState> {
  return {
    sessionId,
    responseComplete: undefined,
    restoredResponseComplete: undefined,
    messages: [],
    streaming: undefined,
    status: active && sessionId ? 'loading' : 'idle',
    isSubmitting: false,
    error: undefined,
    persistenceError: undefined,
  };
}
