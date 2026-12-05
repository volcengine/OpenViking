import type { ReactNode } from 'react';
import type { ConsoleTaskNoticeAction } from './types.js';
import type {
  TaskReference,
  TaskService,
  TaskSnapshot,
} from '../../shared/task-tracking/types.js';

/** 宿主登记的一条任务，字段与调度器的任务引用一致。 One host-tracked task, matching the scheduler reference. */
export type ConsoleTrackedTaskReference = TaskReference;

/**
 * 通知调度的操作句柄。宿主用它登记自己维护进度的任务并推送快照。
 * Handle on the notice scheduler, so a host can register its own tasks and push snapshots.
 */
export interface ConsoleTaskTrackingHandle {
  /** 登记一条任务，返回后续 update/untrack 用的 key。 Registers a task and returns its key. */
  track: (reference: ConsoleTrackedTaskReference) => string;
  /** 用宿主算好的快照更新任务。 Updates the task with a host-computed snapshot. */
  update: (key: string, snapshot: Partial<TaskSnapshot>) => void;
  /** 移除任务。 Removes the task. */
  untrack: (key: string) => void;
}
export type ConsoleTaskService = TaskService;

/**
 * 宿主自己维护进度的通知，例如批量上传：进度和明细都在宿主侧计算，调度器只负责展示。
 * 这类通知不进入任务轮询，状态由宿主随数据更新；同 `id` 原地更新。
 *
 * A notice whose progress the host owns, such as a batch upload: progress and detail are
 * computed host-side and the scheduler only renders them. These notices are not polled;
 * the host updates them as its data changes, and the same `id` updates in place.
 */
export interface ConsoleExternalTaskNotice {
  id: string;
  state: 'loading' | 'success' | 'error' | 'info' | 'warning';
  title: ReactNode;
  description?: ReactNode;
  /** 明细内容，例如每个文件的状态行。Detail content, such as one row per file. */
  detail?: ReactNode;
  /** 明细是否展开；省略时不提供展开入口。 Whether the detail is expanded; omit to hide the toggle. */
  detailExpanded?: boolean;
  /** 展开文案，例如「展开」/「收起」。 Toggle label, e.g. expand or collapse. */
  detailToggleLabel?: string;
  onDetailToggle?: () => void;
  actions?: readonly ConsoleTaskNoticeAction[];
  onAction?: (actionId: string) => void;
  onClose?: () => void;
}
