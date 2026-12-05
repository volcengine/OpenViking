import type { PollState } from './monitoring.js';
import type { TraceSnapshot } from '../../client/monitoring/trace.js';
import type { MonitoringBinding } from '../monitoring/binding.js';
export type TaskStatus =
  'pending' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled';

export interface TaskReference {
  id: string;
  kind?: 'resource' | 'skill' | 'memory' | 'compile';
  uri?: string;
  /** A task status, distinct from the submission response's status. */
  status?: TaskStatus;
}

/**
 * 任务内的一个条目，例如批量上传里的一个文件。宿主按自己的接口适配，组件只按状态展示。
 * One entry inside a task, such as a file in a batch upload. The host adapts its own API;
 * the component only renders the status.
 */
export interface TaskItem {
  /** 条目稳定标识。Stable entry key. */
  key: string;
  /** 展示名称，缺省时只展示状态。Display name; without it only the status shows. */
  name?: string;
  state: 'processing' | 'completed' | 'failed';
  /** 条目失败或跳过时的说明。Explanation when the entry failed or was skipped. */
  detail?: string;
}

export interface TaskSnapshot extends TaskReference {
  /** Identity supplied by the host's existing compile task response or submission. */
  compile?: { name?: string; skillUri?: string };
  stage?: string;
  result?: unknown;
  error?: string;
  /** 批量任务的计数，用于展示「已完成 N/M」。Batch counts, for an N of M summary. */
  counts?: { total: number; completed: number; failed: number };
  /** 批量任务的条目明细，按到达顺序。Batch entry detail, in arrival order. */
  items?: readonly TaskItem[];
  /** Query failures never change the backend task status. */
  queryError?: {
    code: 'request' | 'invalid-response' | 'not-found';
    message?: string;
  };
}

export interface TaskService {
  getTask: (id: string, signal: AbortSignal) => Promise<TaskSnapshot>;
}

export interface TaskSource {
  monitoring?: MonitoringBinding;
  key: string;
  service: TaskService;
  identity: readonly unknown[];
  owners: number;
}

/**
 * 任务来源。`host` 表示宿主通过 `trackedTasks` 或调度句柄显式登记，
 * 这类任务从登记起就展示通知，不等终态。
 *
 * Where a task came from. `host` marks tasks the host registered explicitly, through
 * `trackedTasks` or the tracking handle; those show a notice from registration on, without
 * waiting for a terminal state.
 */
export type TaskOrigin = 'command' | 'memory-commit' | 'tool' | 'host';

export interface TrackedTask extends TaskSnapshot {
  key: string;
  /** All producers that reference this scope/task pair share one query. */
  origins: readonly TaskOrigin[];
}

export const isTaskTerminal = (status?: TaskStatus) =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

export const taskStatuses: readonly string[] = [
  'pending',
  'running',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
];

export interface TaskTrackerEntry {
  monitoring?: PollState;
  origin?: TraceSnapshot['links'][number];
  monitoringRelease?: () => void;
  observedAtStart?: boolean;
  source: TaskSource;
  owners?: Set<object>;
  snapshot: TrackedTask;
  due: number;
  failures: number;
  request?: AbortController;
}
