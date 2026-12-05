import { WorkbenchTaskNoticeList } from './workbench-task-notice-list.js';

import type { Locale } from '../../shared/locale.js';
import { Notification } from '../../shared/primitives/notification/notification.js';
import type { NotificationItem } from '../../shared/primitives/notification/types.js';

export type { NotificationItem } from '../../shared/primitives/notification/types.js';

export function StackedNotification({
  locale,
  notices,
  onRemove,
  moreLabel,
  collapseLabel,
  closeLabel,
}: {
  locale: Locale;
  notices: NotificationItem[];
  onRemove: (_id: string) => void;
  moreLabel: (_count: number) => string;
  collapseLabel: string;
  closeLabel: string;
}) {
  return (
    <Notification
      locale={locale}
      labels={{ close: closeLabel }}
      notices={notices}
      onRemove={onRemove}
      renderList={(input) => (
        <WorkbenchTaskNoticeList
          {...input}
          moreLabel={moreLabel}
          collapseLabel={collapseLabel}
        />
      )}
    />
  );
}
