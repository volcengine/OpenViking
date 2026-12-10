import type {
  TaskRecord,
  TaskStatus,
} from '#legacy/features/workbench/tasks/lib/task-record'
import { normalizeTasks } from '#legacy/features/workbench/tasks/lib/task-record'
import { getOvResult, getTasks } from '#legacy/shared/api/ov-client/index'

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
): Promise<TaskRecord[]> {
  const result = await getOvResult<unknown>(
    getTasks({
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
