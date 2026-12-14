import {
  isTaskTerminal,
  type TrackedTask,
} from '../../shared/task-tracking/types.js';
import type { ConsoleTaskNoticeOptions } from './types.js';

export function selectNotifiableTasks(
  tasks: readonly TrackedTask[],
  commandTaskNotificationsDisabled: boolean | undefined,
  options: ConsoleTaskNoticeOptions | undefined,
  noticeKey: (task: TrackedTask) => string,
) {
  const noticePriority = (task: TrackedTask) =>
    (isTaskTerminal(task.status) ? 4 : 0) +
    (task.uri ? 2 : 0) +
    (task.queryError ? 0 : 1);
  const trackedTasks = tasks.filter(
    (task) =>
      (task.kind !== 'compile' || task.status || task.queryError) &&
      !(commandTaskNotificationsDisabled && task.origins[0] === 'command') &&
      task.origins.some((origin) => origin !== 'command') &&
      (task.origins.includes('host') ||
        (task.kind !== 'resource' && task.origins.includes('tool')) ||
        isTaskTerminal(task.status) ||
        task.queryError) &&
      !options?.delegate?.(task),
  );
  const tasksByNotice = new Map<string, TrackedTask>();
  for (const task of trackedTasks) {
    const key = noticeKey(task);
    const previous = tasksByNotice.get(key);
    if (!previous || noticePriority(task) > noticePriority(previous)) {
      tasksByNotice.set(key, task);
    }
  }
  return tasksByNotice;
}
