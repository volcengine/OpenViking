import type { RefObject } from 'react';
import {
  type AnalyticsReporter,
  type startOperation,
} from '../../../shared/analytics/reporter.js';
import {
  reportReplyFailure,
  type ReplyObservation,
} from './reply-monitoring.js';
import type { VikingBotChatEvent } from './types.js';

type Operation = ReturnType<typeof startOperation> | undefined;

export function firstReplyEvent(
  monitoring: ReplyObservation | undefined,
  analytics: RefObject<AnalyticsReporter | undefined> | undefined,
  operation: Operation,
) {
  let started = false;
  return (event: VikingBotChatEvent) => {
    if (started) return;
    const hasContent =
      ((event.type === 'text' ||
        event.type === 'reasoning' ||
        event.type === 'complete') &&
        Boolean(event.text)) ||
      event.type === 'tool';
    if (!hasContent) return;
    started = true;
    monitoring?.first(event);
    if (operation)
      analytics?.current?.emit('viking_bot_reply_start', operation.finish);
  };
}

export function reportReplyCompletion(
  monitoring: ReplyObservation | undefined,
  reporter: AnalyticsReporter | undefined,
  operation: Operation,
  interrupted: boolean,
  recoveryFailed: boolean,
) {
  if (recoveryFailed) {
    const failure = new Error('The recovered VikingBot turn failed');
    monitoring?.fail(failure);
    reportReplyFailure(reporter, operation, false, failure);
  } else {
    monitoring?.finish(interrupted);
    if (operation)
      reporter?.emit(
        interrupted ? 'viking_bot_reply_cancel' : 'viking_bot_reply_success',
        operation.finish,
      );
  }
}
