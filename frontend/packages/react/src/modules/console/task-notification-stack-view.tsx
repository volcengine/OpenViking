import { useCallback, useMemo } from 'react';
import type { Locale } from '../../shared/locale.js';
import type { NotificationItem } from '../../shared/primitives/notification/types.js';
import { TaskNoticeStack } from './task-notice-stack.js';
import type { TaskNotice } from './use-task-notices.js';
import { StackedNotificationView } from '../../shared/primitives/notification/stacked-notification.js';
import { useStackNotices } from '../../shared/primitives/notice/use-stack-notices.js';

interface TaskNotificationStackViewProps {
  notificationStyle?: 'native' | 'workbench';
  locale: Locale;
  taskNotices: TaskNotice[];
  extraNotices?: readonly NotificationItem[];
  onRemoveExtraNotice?: (id: string) => void;
  onRemove: (id: string) => void;
  moreLabel: (count: number) => string;
  collapseLabel: string;
  closeLabel: string;
}

function cardClass(item: NotificationItem) {
  return `ov-task-notice-card ${item.className ?? ''}`.trim();
}

export function TaskNotificationStackView({
  notificationStyle,
  locale,
  taskNotices,
  extraNotices,
  onRemove,
  onRemoveExtraNotice,
  moreLabel,
  collapseLabel,
  closeLabel,
}: TaskNotificationStackViewProps) {
  // Keep the two namespaces distinct even if a host reuses a task ID.
  const removable = Boolean(onRemoveExtraNotice);
  const extras = useMemo(
    () =>
      (extraNotices ?? []).map((item) => ({
        ...item,
        id: 'extra:' + item.id,
        ...(!removable ? { closable: false, duration: 0 } : {}),
        ...(notificationStyle === 'workbench'
          ? {}
          : { className: cardClass(item) }),
      })),
    [extraNotices, notificationStyle, removable],
  );
  const notices = [
    ...extras,
    ...taskNotices.map((item) => ({
      ...item,
      id: 'task:' + item.id,
      duration: 0,
      ...(notificationStyle === 'workbench'
        ? {}
        : { className: cardClass(item) }),
    })),
  ];
  const remove = useCallback(
    (key: string) => {
      if (key.startsWith('extra:')) onRemoveExtraNotice?.(key.slice(6));
      else onRemove(key.slice(5));
    },
    [onRemove, onRemoveExtraNotice],
  );
  const cards = useStackNotices(notices, remove);
  return notificationStyle === 'workbench' ? (
    <StackedNotificationView
      onRemove={remove}
      labels={{ more: moreLabel, close: closeLabel, collapse: collapseLabel }}
      locale={locale}
      notices={cards}
    />
  ) : (
    <TaskNoticeStack
      notices={cards}
      onRemove={remove}
      {...{ moreLabel, collapseLabel, closeLabel }}
    />
  );
}
