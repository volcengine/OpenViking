import { useEffect, useRef } from 'react';
import { useTaskTracking } from '../../shared/task-tracking/context.js';
import type {
  ConsoleProps,
  ConsoleTaskOptions,
  ConsoleTaskService,
} from './types.js';

/** A declared list owns only its registrations, never another route's tasks. */
export function ConsoleTrackedTasks({
  tasks,
  ...options
}: Pick<ConsoleProps, 'scopeKey'> & {
  taskService?: ConsoleTaskService;
  tasks: NonNullable<ConsoleTaskOptions['tracked']>;
}) {
  const { tracker, source, signal } = useTaskTracking(options);
  const owned = useRef(new Map<string, string>());

  // Keep the original owner across list updates. Release it on identity changes
  // even if the shared source is still retained by another command or view.
  useEffect(() => {
    const registrations = owned.current;
    const release = () => {
      for (const key of registrations.values()) tracker.untrack(key, owned);
      registrations.clear();
    };
    signal?.addEventListener('abort', release, { once: true });
    return () => {
      signal?.removeEventListener('abort', release);
      release();
    };
  }, [tracker, source, signal]);

  // Synchronize committed host data with the external scheduler.
  useEffect(() => {
    if (signal?.aborted) return;
    const registrations = owned.current;
    const listed = new Set<string>();
    for (const task of tasks) {
      if (!task.id.trim()) continue;
      listed.add(task.id);
      if (!registrations.has(task.id))
        registrations.set(
          task.id,
          tracker.track(task, source, undefined, 'tool', owned),
        );
    }
    for (const [id, key] of registrations) {
      if (!listed.has(id)) {
        tracker.untrack(key, owned);
        registrations.delete(id);
      }
    }
  }, [tracker, source, tasks, signal]);
  return null;
}
