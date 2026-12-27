import { trackDelivery } from './chat-delivery.js';
import {
  firstReplyEvent,
  reportReplyCompletion,
} from './chat-reply-reporting.js';
import {
  reportReplyFailure,
  type ReplyObservation,
} from './reply-monitoring.js';
import { appendReplyError } from './reply-error-message.js';
import { startOperation } from '../../../shared/analytics/reporter.js';
import type {
  VikingBotDraft,
  VikingBotMessage,
} from '../../../components/viking-bot/model.js';
import { createChatTimeline, type AppendInput } from './chat-timeline.js';
import { OvClientError } from '../../../client/errors.js';
import { recoverDraft } from './recover-draft.js';
import type { VikingBotChatService, VikingBotChatState } from './types.js';

/** One request owns its accumulator and snapshot, never a global conversation. */
export async function runChat({
  service,
  analytics,
  monitoring,
  state,
  draft,
  onDelivered,
  undelivered,
  signal,
  current,
  update,
  save,
  attach,
}: {
  service: VikingBotChatService;
  monitoring?: ReplyObservation;
  analytics?: import('react').RefObject<
    | import('../../../shared/analytics/reporter.js').AnalyticsReporter
    | undefined
  >;
  state: VikingBotChatState;
  draft: VikingBotDraft;
  onDelivered?: () => void;
  undelivered: VikingBotDraft[];
  signal: AbortSignal;
  current: () => boolean;
  update: (patch: Partial<VikingBotChatState>) => void;
  attach: (append: AppendInput) => void;
  save: (sessionId: string, messages: VikingBotMessage[]) => void;
}) {
  const operation = analytics?.current && startOperation();
  if (operation) {
    analytics?.current?.emit('viking_bot_message_submit', () => ({
      operation_id: operation.operation_id,
    }));
  }
  const timeline = createChatTimeline(state.messages, draft, current, update);
  attach(timeline.append);
  update({
    status: 'streaming',
    responseComplete: false,
    restoredResponseComplete: undefined,
    error: undefined,
    persistenceError: undefined,
    isSubmitting: false,
  });
  timeline.publish();
  let { sessionId } = state;
  const recoveredDraft = recoverDraft(undelivered, draft);
  const recovered = sessionId
    ? []
    : state.messages.filter((message) => message.role === 'user');
  let streamStarted = false;
  let complete = false;
  let interrupted = false;
  let recoveredHistory:
    | Extract<
        import('./types.js').VikingBotChatEvent,
        { type: 'recovered-history' }
      >
    | undefined;
  const reportFirstToken = firstReplyEvent(monitoring, analytics, operation);
  const delivery = trackDelivery(current, signal, onDelivered, undelivered);
  let renderer = false;
  let stage:
    | import('../../../shared/monitoring/trace/span.js').MonitoringSpan
    | undefined;
  try {
    signal.throwIfAborted();
    if (!sessionId) {
      const session = await service.createSession(signal);
      if (!current()) return false;
      sessionId = session.id;
      update({ sessionId });
      save(sessionId, recovered);
    }
    streamStarted = true;
    for await (const event of service.stream(
      { sessionId, ...recoveredDraft },
      signal,
      delivery.accept,
    )) {
      if (!current()) return false;
      // A stream event acknowledges delivery; creating a session does not.
      delivery.accept();
      signal.throwIfAborted();
      if (event.type === 'recovered-history') {
        recoveredHistory = event;
        complete = true;
        interrupted = event.outcome === 'interrupted';
        break;
      }
      reportFirstToken(event);
      renderer = true;
      stage = monitoring?.span.child('normalize-response');
      await timeline.apply(event);
      stage?.finish();
      renderer = false;
      signal.throwIfAborted();
      if (event.type === 'complete' || event.type === 'interrupted') {
        complete = true;
        interrupted = event.type === 'interrupted';
        break;
      }
    }
    if (!current()) return false;
    signal.throwIfAborted();
    if (!complete) {
      throw new OvClientError({
        code: 'BOT_STREAM_TRUNCATED',
        message: 'VikingBot stream ended before a terminal event',
      });
    }
    renderer = true;
    stage = monitoring?.span.child('view-commit');
    const finished = recoveredHistory
      ? { messages: recoveredHistory.messages, added: [] }
      : await timeline.finish({ interrupted });
    if (!current()) return false;
    const recoveryFailed = recoveredHistory?.outcome === 'failed';
    save(sessionId, finished.added);
    update({
      messages: finished.messages,
      streaming: undefined,
      status: recoveryFailed ? 'error' : 'idle',
      responseComplete: !interrupted && !recoveryFailed,
      isSubmitting: false,
    });
    stage?.finish();
    reportReplyCompletion(
      monitoring,
      analytics?.current,
      operation,
      interrupted,
      recoveryFailed,
    );
    return !interrupted && !recoveryFailed;
  } catch (error) {
    stage?.finish(signal.aborted ? 'cancelled' : 'failed');
    monitoring?.fail(error, renderer);
    if (!current()) return false;
    reportReplyFailure(
      analytics?.current,
      operation || undefined,
      signal.aborted,
      error,
    );
    if (!delivery.accepted()) {
      // The stream submits the entire recovered draft. An uncertain result
      // retires that batch without acknowledging it to the composer.
      if (
        streamStarted &&
        error instanceof Error &&
        'code' in error &&
        error.code === 'BOT_DELIVERY_UNKNOWN'
      ) {
        undelivered.length = 0;
      } else {
        undelivered.push(draft);
      }
    }
    const finished = await timeline.finish({
      persistPartial: signal.aborted,
      interrupted: signal.aborted,
    });
    if (!current()) return false;
    const failure = error instanceof Error ? error : new Error(String(error));
    const messages = signal.aborted
      ? finished.messages
      : appendReplyError(finished.messages, failure);
    // Queue persisted history before announcing that the reply is idle.
    if (sessionId) {
      save(sessionId, finished.added);
    }
    update({
      messages,
      streaming: undefined,
      status: signal.aborted ? 'idle' : 'error',
      isSubmitting: false,
      ...(!signal.aborted ? { error: failure } : {}),
    });
    return false;
  }
}
