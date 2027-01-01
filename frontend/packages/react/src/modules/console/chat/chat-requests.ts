import { asBotError as asError } from './errors.js';
import { loadHistory } from './chat-history.js';
import type { createPersistence } from './chat-persistence.js';
import type { AnalyticsReporter } from '../../../shared/analytics/reporter.js';
import type { MonitoringBinding } from '../../../shared/monitoring/binding.js';
import type { MonitoringSpan } from '../../../shared/monitoring/trace/span.js';
import { observeReply } from './reply-monitoring.js';
import type { VikingBotDraft } from '../../../components/viking-bot/model.js';
import { steerInput } from './steer-input.js';
import type { AppendInput } from './chat-timeline.js';
import { runChat } from './chat-run.js';
import type {
  VikingBotChatResult,
  VikingBotChatService,
  VikingBotChatState,
} from './types.js';

export interface ChatRequests {
  controller?: AbortController;
  append?: AppendInput;
  commitAfterReply?: AbortController;
}

export function createChatRequests({
  service,
  monitoring,
  analytics,
  requests,
  persistence,
  undelivered,
  getState,
  isActive,
  current,
  signalFor,
  update,
  leaveAfterReply,
}: {
  service: VikingBotChatService;
  monitoring?: MonitoringBinding;
  analytics?: import('react').RefObject<AnalyticsReporter | undefined>;
  requests: ChatRequests;
  persistence: ReturnType<typeof createPersistence>;
  undelivered: VikingBotDraft[];
  getState: () => VikingBotChatState;
  isActive: () => boolean;
  current: (controller: AbortController) => boolean;
  signalFor: (controller: AbortController) => AbortSignal;
  update: (patch: Partial<VikingBotChatState>, span?: MonitoringSpan) => void;
  leaveAfterReply: () => void;
}) {
  const reload = async () => {
    const { sessionId } = getState();
    if (!isActive() || !sessionId || requests.controller) {
      return;
    }
    const controller = new AbortController();
    requests.controller = controller;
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
        requests.controller = undefined;
      }
    }
  };
  const send: VikingBotChatResult['send'] = async (input, onDelivered) => {
    const state = getState();
    const draft =
      typeof input === 'string' ? { text: input, attachments: [] } : input;
    const hasInput =
      draft.text.trim() || draft.attachments.length || draft.references?.length;
    if (!isActive() || !hasInput) {
      return false;
    }
    if (requests.controller) {
      const controller = requests.controller;
      return steerInput({
        service,
        sessionId: getState().sessionId,
        draft,
        append: requests.append,
        signal: signalFor(controller),
        current: () => current(controller),
        update,
        submitting: state.isSubmitting,
      });
    }
    const controller = new AbortController();
    requests.controller = controller;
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
          requests.append = append;
        },
      });
    } finally {
      reply?.cancel();
      if (current(controller)) {
        requests.controller = undefined;
        requests.append = undefined;
        if (requests.commitAfterReply === controller) {
          requests.commitAfterReply = undefined;
          leaveAfterReply();
        }
      }
    }
  };
  const abort = async () => {
    const controller = requests.controller;
    const id = getState().sessionId;
    if (!controller) {
      return;
    }
    try {
      if (id && service.interrupt && getState().status === 'streaming') {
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
  };
  const queueLeave = () => {
    if (requests.controller && getState().status === 'streaming') {
      requests.commitAfterReply = requests.controller;
    } else {
      leaveAfterReply();
    }
  };
  return { reload, send, abort, queueLeave };
}
