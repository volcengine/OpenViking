import { useEffect, useMemo, useRef } from 'react';
import { useTaskTrackerContext } from '../../shared/task-tracking/context.js';
import type { ConsoleTrackedTaskReference } from './types.js';

/** Register host-discovered tasks with the shared scheduler for this owner's lifetime. */
export function ConsoleTrackedTasks({
  tasks,
}: {
  tasks?: readonly ConsoleTrackedTaskReference[];
}) {
  const tracking = useTaskTrackerContext();
  const tracked = useRef(new Map<string, string>());
  const source = useMemo(
    () =>
      tracking?.service
        ? tracking.tracker.source(
            ['console-host-tasks', tracking.service],
            tracking.service,
          )
        : undefined,
    [tracking],
  );
  // Retain the source across task-list changes so pending task reads can finish.
  useEffect(() => {
    if (!tracking || !source) {
      return;
    }
    const release = tracking.tracker.retain(source);
    return () => {
      tracked.current.clear();
      release();
    };
  }, [tracking, source]);
  useEffect(() => {
    if (!tracking || !source) {
      return;
    }
    const next = new Map<string, string>();
    for (const task of tasks ?? []) {
      next.set(
        task.id,
        tracked.current.get(task.id) ?? tracking.tracker.track(task, source),
      );
    }
    tracked.current.forEach((taskKey, id) => {
      if (!next.has(id)) {
        tracking.tracker.untrack(taskKey);
      }
    });
    tracked.current = next;
  }, [source, tasks, tracking]);
  return null;
}
