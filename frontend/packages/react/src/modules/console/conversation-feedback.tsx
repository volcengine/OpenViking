import { getFeedbackCopy } from './feedback-copy.js';
import { useCallback, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { OvClientError } from '../../client/errors.js';
import { ErrorNotification } from '../../shared/feedback/error-notification.js';
import { MessageFeedback } from '../../shared/feedback/message-feedback.js';
import type { VikingBotChatResult } from './chat/types.js';

export function renderConversationFeedback(
  chat: VikingBotChatResult,
  validationFeedback: ReactNode,
  { scopeKey }: { scopeKey?: string },
) {
  const error = chat.messages.some(
    (message) => message.clientError === chat.error,
  )
    ? chat.persistenceError
    : (chat.error ?? chat.persistenceError);
  if (!error) return validationFeedback;
  const copy = getFeedbackCopy();
  return (
    <>
      <ConversationFeedback
        key={`${scopeKey ?? ''}:${chat.sessionId ?? 'new'}`}
        title={
          error === chat.persistenceError
            ? copy.persistFailed
            : copy.requestFailed
        }
        error={error}
      />
      {validationFeedback}
    </>
  );
}

export function ConversationFeedback({
  error,
  title,
}: {
  error: Error;
  title: string;
}) {
  const id = useId();
  const identity = error.cause ?? error;
  const [dismissed, setDismissed] = useState<{ identity: unknown }>();
  const dismiss = useCallback(() => setDismissed({ identity }), [identity]);
  const notices = useMemo(
    () =>
      Object.is(dismissed?.identity, identity)
        ? []
        : [{ id, type: 'warning' as const, content: error.message }],
    [dismissed, identity, id, error.message],
  );
  // This code is produced by local attachment validation before the request.
  if (
    error instanceof OvClientError &&
    error.code === 'BOT_INVALID_ATTACHMENT'
  ) {
    return <MessageFeedback notices={notices} onRemove={dismiss} />;
  }
  return (
    <ErrorNotification title={title} identity={identity} error={error}>
      {error.message}
    </ErrorNotification>
  );
}
