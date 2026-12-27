import { useId, useMemo, type ReactNode } from 'react';
import { Notice } from '../primitives/notice/notice.js';
import type { NoticeItem } from '../primitives/notice/types.js';

export function FloatingNotification({
  title,
  content,
  btn,
  type,
  className,
  duration = 0,
  dismiss,
  closeLabel,
}: {
  title?: ReactNode;
  content: ReactNode;
  btn?: ReactNode;
  className?: string;
  duration?: number;
  type: 'error' | 'success' | 'info' | 'warning' | 'loading';
  dismiss?: () => void;
  closeLabel?: string;
}) {
  const id = useId();
  const notice = useMemo<NoticeItem>(
    () => ({
      id,
      type,
      title,
      content,
      btn,
      className,
      duration,
      closable: Boolean(dismiss),
    }),
    [id, type, title, content, btn, className, duration, dismiss],
  );
  return (
    <Notice
      active
      kind="notification"
      notice={notice}
      closeLabel={closeLabel ?? ''}
      onRemove={() => dismiss?.()}
    />
  );
}
