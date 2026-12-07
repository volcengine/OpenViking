import { getBuiltInLabels } from './built-in-labels.js';
import { FloatingNotification } from './floating-notification.js';
import { createPortal } from 'react-dom';
import { CopyError } from './copy-error.js';

import { NotificationScopeContext } from './notification-context.js';
import {
  useContext,
  useCallback,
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
  if (hidden || owner?.active === false) {
    return null;
  }
  const notification = (
    <FloatingNotification
      title={title}
      content={children ?? text.unavailable}
      btn={buttons}
      type="error"
      duration={3000}
      dismiss={dismiss}
      closeLabel={text.closeNotification}
    />
  );
  const container = owner?.locale === locale ? owner.container : undefined;
  return container
    ? createPortal(notification, container)
    : createPortal(
        <div className="ov-request-notices">{notification}</div>,
        document.body,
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
