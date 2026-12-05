import studioI18n from '#/i18n/core'
import type {
  TaskRecord,
  TaskStatus,
} from '#/features/workbench/tasks/lib/task-record'
import { normalizeTasks } from '#/features/workbench/tasks/lib/task-record'
import { getOvResult, getTasks } from '#/shared/api/ov-client/index'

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

export const TASK_PAGE_SIZE = 200

export async function fetchTasks(
  taskType: TaskTypeFilter,
  status: TaskStatusFilter,
  signal?: AbortSignal,
): Promise<TaskRecord[]> {
  const tasks: TaskRecord[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined

  for (;;) {
    const query = {
      limit: TASK_PAGE_SIZE,
      pagination: 'cursor',
      ...(cursor ? { cursor } : {}),
      ...(taskType === 'all' ? {} : { task_type: taskType }),
      ...(status === 'all' ? {} : { status }),
    }
    const result = await getOvResult<unknown>(getTasks({ query, signal }))
    if (!result || typeof result !== 'object' || !('items' in result)) {
      throw new Error(studioI18n.t('studio:errors.invalidTaskResponse'))
    }
    const page = result as {
      items: unknown
      has_more?: boolean
      next_cursor?: string | null
    }
    if (!Array.isArray(page.items) || typeof page.has_more !== 'boolean') {
      throw new Error(studioI18n.t('studio:errors.invalidTaskResponse'))
    }
    tasks.push(...normalizeTasks(page.items))
    if (!page.has_more) break
    if (
      typeof page.next_cursor !== 'string' ||
      !page.next_cursor ||
      seenCursors.has(page.next_cursor)
    ) {
      throw new Error(studioI18n.t('tasksPage:pagination.incomplete'))
    }
    seenCursors.add(page.next_cursor)
    cursor = page.next_cursor
  }

  return tasks.sort(
    (left, right) =>
      Number(right.created_at || 0) - Number(left.created_at || 0),
  )
}
