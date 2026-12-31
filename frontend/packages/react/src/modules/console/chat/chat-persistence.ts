import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import type { MonitoringBinding } from '../../../shared/monitoring/binding.js';
import type { MonitoringSpan } from '../../../shared/monitoring/trace/span.js';
import {
  scopeService,
  isNativeService,
} from '../../../shared/monitoring/service.js';
import { persistenceSpan } from './reply-monitoring.js';
import type {
  VikingBotChatResult,
  VikingBotChatService,
  VikingBotChatState,
} from './types.js';

export function createPersistence(
  service: VikingBotChatService,
  options: {
    persistenceDisabled?: boolean;
    signal: () => AbortSignal;
    current: (sessionId: string) => boolean;
    failed: (error?: Error) => void;
    monitoring?: MonitoringBinding;
  },
) {
  let pending = Promise.resolve();
  const failedWrites = new Map<
    string,
    { messages: VikingBotMessage[]; error: Error }
  >();
  const enabled = !options.persistenceDisabled && Boolean(service.saveMessage);

  function enqueue(
    id: string,
    messages: VikingBotMessage[],
    parent?: MonitoringSpan,
  ) {
    const signal = options.signal();
    pending = pending.then(async () => {
      if (signal.aborted) {
        return;
      }
      const unsaved = [...(failedWrites.get(id)?.messages ?? []), ...messages];
      if (!unsaved.length) {
        return;
      }
      const span = persistenceSpan(options.monitoring, parent);
      const scoped = scopeService(service, span);
      let saved = 0;
      try {
        for (const message of unsaved) {
          signal.throwIfAborted();
          if (!message.clientError) {
            await scoped.saveMessage!(id, message, signal);
          }
          saved++;
        }
        span?.finish();
        if (failedWrites.delete(id) && options.current(id)) {
          options.failed();
        }
      } catch (error) {
        span?.fail(
          'console_chat_history_save_fail',
          error,
          {},
          isNativeService(service) ? 'storage' : 'host-service',
          signal,
        );
        const failure =
          error instanceof Error ? error : new Error(String(error));
        failedWrites.set(id, {
          messages: unsaved.slice(saved),
          error: failure,
        });
        if (options.current(id) && !signal.aborted) {
          options.failed(failure);
        }
      }
    });
    return pending;
  }

  async function waitForWrites(id: string) {
    await pending;
    if (failedWrites.has(id)) {
      await enqueue(id, []);
      const failure = failedWrites.get(id);
      if (failure) {
        throw failure.error;
      }
    }
  }

  return {
    enabled,
    get pending() {
      return pending;
    },
    waitForWrites,
    commit(
      submit: VikingBotChatResult['commitSession'],
      getState: () => VikingBotChatState | undefined,
    ): VikingBotChatResult['commitSession'] {
      if (!submit) {
        return;
      }
      return async (id, callerSignal, commitOptions) => {
        const signal = AbortSignal.any([callerSignal, options.signal()]);
        signal.throwIfAborted();
        await waitForWrites(id);
        signal.throwIfAborted();
        const state = getState();
        if (state?.sessionId !== id || state.status !== 'idle') {
          throw new DOMException('The session changed', 'AbortError');
        }
        return submit(id, signal, commitOptions);
      };
    },
    save(
      sessionId: string,
      messages: VikingBotMessage[],
      parent?: MonitoringSpan,
    ) {
      if (enabled) {
        void enqueue(sessionId, messages, parent);
      }
    },
  };
}

export function closeChatLifetime(
  lifetime: AbortController,
  persistAfterLeaving: boolean,
  pendingWrites: Promise<void>,
) {
  if (persistAfterLeaving) {
    // The queued saves on this scope may finish after the UI unmounts.
    // The provider signal still cancels writes when the identity changes.
    void pendingWrites.finally(() => lifetime.abort());
  } else {
    lifetime.abort();
  }
}
