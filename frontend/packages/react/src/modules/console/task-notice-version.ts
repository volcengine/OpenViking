import type { Locale } from '../../shared/locale.js';
import type { NotificationItem } from '../../shared/primitives/notification/types.js';
import type { TrackedTask } from '../../shared/task-tracking/types.js';
import type {
  ConsoleTaskNoticeContent,
  ConsoleTaskNoticeOptions,
  ConsoleTaskTrackingHandle,
} from './types.js';

export type OpenUri = (_uri: string) => void;

export interface ConsoleTaskNotificationsProps {
  locale: Locale;
  commandTaskNotificationsDisabled?: boolean;
  notificationStyle?: 'native' | 'workbench';
  extraNotices?: readonly NotificationItem[];
  onRemoveExtraNotice?: (_id: string) => void;
  /** 宿主翻译刷新版本号；远端词条异步到达时递增以重放通知。 */
  translationRevision?: number;
  onOpenMemoryUri?: OpenUri;
  notices?: ConsoleTaskNoticeOptions;
  onTaskTrackingChange?: (
    _handle: ConsoleTaskTrackingHandle | undefined,
  ) => void;
}

export function buildTaskNoticeVersion({
  locale,
  copyRevision,
  translationRevision,
  task,
  override,
  memoryCompleted,
  target,
}: {
  locale: Locale;
  copyRevision: number;
  translationRevision: number;
  task: TrackedTask;
  override?: Partial<ConsoleTaskNoticeContent>;
  memoryCompleted: boolean;
  target?: string;
}): string {
  return JSON.stringify([
    locale,
    copyRevision,
    translationRevision,
    task.key,
    task.status,
    task.stage,
    task.error,
    task.queryError,
    task.uri,
    task.compile,
    override?.type,
    override?.resourceUriDisabled,
    task.counts,
    task.items,
    memoryCompleted,
    target,
  ]);
}
