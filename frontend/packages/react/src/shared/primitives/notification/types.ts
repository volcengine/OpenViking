export type {
  NoticeType as NotificationType,
  NoticeConfig as NotificationConfig,
  NoticeItem as NotificationItem,
  NoticeLabels as NotificationLabels,
  NoticeOptions as NotificationOptions,
  NoticeApi as NotificationApi,
} from '../notice/types.js';

export interface StackedNotificationProps {
  /** 由宿主管理的列表，每条至少需要 id、type 和 content。Supply an ID, type and content per item. */
  notices: import('../notice/types.js').NoticeItem[];
  /** 指定挂载节点，省略使用默认浮层。Optional portal target. */
  container?: HTMLElement | null;
  /** 按需覆盖更多、收起和关闭提示。Optional stack and close labels. */
  labels?: {
    more?: (_count: number) => string;
    collapse?: string;
    close?: string;
  };
  /** 关闭或超时后按 id 更新列表。Remove the dismissed ID from notices. */
  onRemove: (_id: string) => void;
}
