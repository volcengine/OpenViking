import { getBuiltInLabels } from './built-in-labels.js';
import { CopyError, readErrorDiagnostics } from './copy-error.js';
import { NotificationScopeContext } from './notification-context.js';
import {
  StackedNotification,
  type NotificationItem,
} from '../primitives/notification/stacked-notification.js';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useLocale } from '../locale-context.js';
import type { Locale } from '../locale.js';

/** Present an existing failure without adding a row to the owning view. */
export function ErrorNotification({
  title,
  children,
  identity = children,
  actions,
  error,
  fromRequest,
  onDismiss,
  locale: localeProp,
}: {
  title: ReactNode;
  children?: ReactNode;
  identity?: unknown;
  actions?: ReactNode;
  error?: unknown;
  fromRequest?: boolean;
  onDismiss?: () => void;
  locale?: Locale;
}) {
  const locale = useLocale(localeProp);
  const text = getBuiltInLabels();
  const noticeId = useId();
  const [dismissed, setDismissed] = useState<{ identity: unknown }>();
  const owner = useContext(NotificationScopeContext);
  const hidden =
    (!fromRequest && owner?.errors.wasReported(error)) ||
    (dismissed && Object.is(dismissed.identity, identity));
  const dismiss = useCallback(() => {
    setDismissed({ identity });
    onDismiss?.();
  }, [identity, onDismiss]);
  const buttons = useMemo(
    () => (
      <>
        <CopyError error={error} identity={identity} locale={locale} />
        {actions}
      </>
    ),
    [error, identity, locale, actions],
  );
  const diagnostics = useMemo(() => readErrorDiagnostics(error), [error]);
  const body = children ?? text.unavailable;
  const bodyText = typeof body === 'string' ? body : undefined;
  const showRequestId = Boolean(
    diagnostics.requestId &&
    (!bodyText || !bodyText.includes(diagnostics.requestId)),
  );
  const showLogId = Boolean(
    diagnostics.logId &&
    diagnostics.logId !== diagnostics.requestId &&
    (!bodyText || !bodyText.includes(diagnostics.logId)),
  );
  const content = useMemo(
    () =>
      showRequestId || showLogId ? (
        <>
          <div className="ov-error-notification__body">{body}</div>
          {showRequestId && (
            <div className="ov-error-notification__meta">
              {text.requestId}: {diagnostics.requestId}
            </div>
          )}
          {showLogId && (
            <div className="ov-error-notification__meta">
              Log ID: {diagnostics.logId}
            </div>
          )}
        </>
      ) : (
        <div className="ov-error-notification__body">{body}</div>
      ),
    [
      body,
      diagnostics.logId,
      diagnostics.requestId,
      showLogId,
      showRequestId,
      text.requestId,
    ],
  );
  const notice = useMemo<NotificationItem>(
    () => ({
      id: noticeId,
      type: 'error',
      title,
      content,
      btn: buttons,
      duration: 3000,
      closable: true,
    }),
    [noticeId, title, content, buttons],
  );
  const useScopedStack = Boolean(owner && owner.locale === locale);
  const visible = !hidden && owner?.active !== false;
  useEffect(() => {
    if (!useScopedStack || !owner) {
      return;
    }
    if (!visible) {
      owner.unregisterNotice(noticeId);
      return;
    }
    owner.registerNotice(noticeId, notice, dismiss);
    return () => {
      owner.unregisterNotice(noticeId);
    };
  }, [useScopedStack, owner, visible, noticeId, notice, dismiss]);

  if (!visible || useScopedStack) {
    return null;
  }
  return (
    <StackedNotification
      locale={locale}
      notices={[notice]}
      onRemove={dismiss}
      labels={{
        more: text.moreNotices,
        collapse: text.collapseNotices,
        close: text.closeNotification,
      }}
    />
  );
}

/** The Client already parses transport errors; UI keeps only their readable reason. */
export function errorMessage(error: unknown): string | undefined {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : undefined;
  return message?.trim() ? message : undefined;
}
