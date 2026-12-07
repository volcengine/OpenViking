import {
  Button,
  Notification,
  type NotificationProps,
} from '@arco-design/web-react';
import { IconClose, IconLoading } from '@arco-design/web-react/icon/index.js';
import { useEffect, useId, useState } from 'react';

export function FloatingNotification({
  title,
  content,
  btn,
  type,
  className,
  duration = 0,
  dismiss,
  closeLabel,
}: Pick<
  NotificationProps,
  'title' | 'content' | 'btn' | 'className' | 'duration'
> & {
  type: 'error' | 'success' | 'info' | 'warning' | 'loading';
  dismiss?: () => void;
  closeLabel?: string;
}) {
  const id = useId();
  const instance = Notification.useNotification();
  // Arco creates a new API and holder on every call. Keep the matched pair for
  // this card so a status or locale update replaces the same notification.
  const [[api, holder]] = useState(() => instance);
  // Keep the imperative Arco holder in sync with committed React state. Defer
  // publication until the holder is mounted and cancel it on change/unmount.
  // Unmounting the holder also removes the rendered Arco card.
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) {
        return;
      }
      const loading = type === 'loading';
      api[loading ? 'info' : type]?.({
        id,
        title,
        content: loading ? <span aria-busy="true">{content}</span> : content,
        btn,
        className,
        icon: loading ? <IconLoading spin /> : undefined,
        closable: Boolean(dismiss),
        closeIcon: dismiss ? (
          <Button
            type="text"
            size="mini"
            iconOnly
            aria-label={closeLabel}
            icon={<IconClose />}
            onClick={(event) => {
              event.stopPropagation();
              dismiss();
            }}
          />
        ) : undefined,
        onClose: dismiss,
        duration,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    api,
    id,
    title,
    content,
    btn,
    type,
    className,
    duration,
    dismiss,
    closeLabel,
  ]);
  return holder;
}
