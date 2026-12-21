import type { TaskSummary } from '@ov-server/api/v1/tasks'

import type {
  TaskRecord,
  TaskStatus,
} from '#/features/workbench/tasks/lib/task-record'
import { normalizeTasks } from '#/features/workbench/tasks/lib/task-record'
import { getOvResult, getTasks, ovClient } from '#/shared/api/ov-client/index'

export type TaskStatusFilter = Exclude<TaskStatus, 'unknown'> | 'all'

export type TaskTypeFilter =
  | 'compile'
  | 'add_resource'
  | 'add_skill'
  | 'admin_reindex'
  | 'connector_import'
  | 'session_commit'
  | 'snapshot_restore_reindex'
  | 'all'

export const MAX_TASKS = 200

export async function fetchTasks(
  taskType: TaskTypeFilter,
  status: TaskStatusFilter,
  headers?: Record<string, string>,
): Promise<TaskRecord[]> {
  const result = await getOvResult<unknown>(
    getTasks({
      ...(headers ? { headers } : {}),
      query: {
        limit: MAX_TASKS,
        ...(taskType === 'all' ? {} : { task_type: taskType }),
        ...(status === 'all' ? {} : { status }),
      },
    }),
  )
  return normalizeTasks(result).sort(
    (left, right) =>
      Number(right.created_at || 0) - Number(left.created_at || 0),
  )
}

export async function fetchTaskSummary(
  taskType: TaskTypeFilter,
  headers?: Record<string, string>,
): Promise<TaskSummary> {
  return getOvResult<TaskSummary>(
    ovClient.client.get({
      url: '/api/v1/tasks/summary',
      ...(headers ? { headers } : {}),
      query: taskType === 'all' ? {} : { task_type: taskType },
    }),
  )
}
