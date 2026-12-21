import { getFeedbackCopy } from './feedback-copy.js';
import { useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { OvClientError } from '../../client/errors.js';
import { ErrorNotification } from '../../shared/feedback/error-notification.js';
import type { Locale } from '../../shared/locale.js';
import { MessageFeedback } from '../../shared/feedback/message-feedback.js';
import type { VikingBotChatResult } from './chat/types.js';

export function renderConversationFeedback(
  chat: VikingBotChatResult,
  validationFeedback: ReactNode,
  { locale, scopeKey }: { locale: Locale; scopeKey?: string },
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
        locale={locale}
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
  locale,
}: {
  error: Error;
  title: string;
  locale: Locale;
}) {
  const id = useId();
  const identity = error.cause ?? error;
  const [dismissed, setDismissed] = useState<{ identity: unknown }>();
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
    return (
      <MessageFeedback
        notices={notices}
        onRemove={() => setDismissed({ identity })}
      />
    );
  }
  return (
    <ErrorNotification
      title={title}
      identity={identity}
      error={error}
      locale={locale}
    >
      {error.message}
    </ErrorNotification>
  );
}
