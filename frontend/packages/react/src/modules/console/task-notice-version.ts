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
  extraNotices?: readonly NotificationItem[];
  onRemoveExtraNotice?: (_id: string) => void;
  onOpenMemoryUri?: OpenUri;
  notices?: ConsoleTaskNoticeOptions;
  onTaskTrackingChange?: (
    _handle: ConsoleTaskTrackingHandle | undefined,
  ) => void;
}

export function buildTaskNoticeVersion({
  locale,
  copyRevision,
  task,
  override,
  memoryCompleted,
  target,
}: {
  locale: Locale;
  copyRevision: number;
  task: TrackedTask;
  override?: Partial<ConsoleTaskNoticeContent>;
  memoryCompleted: boolean;
  target?: string;
}): string {
  return JSON.stringify([
    locale,
    copyRevision,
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
