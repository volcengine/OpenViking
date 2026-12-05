import { useEffect, useRef } from 'react';
import { useTaskTrackerContext } from '../../shared/task-tracking/context.js';
import type { TaskSource } from '../../shared/task-tracking/types.js';
import type { ConsoleProps } from './types.js';

export function useConsoleHostTasks(tasks: ConsoleProps['trackedTasks']) {
  const tracking = useTaskTrackerContext();
  const source = useRef<TaskSource | undefined>(undefined);
  const owned = useRef(new Map<string, string>());

  // Effect necessity: maintain a source in the external scheduler across renders.
  // Only scope changes or unmount release it; cleanup drops this Console's task
  // ownership without removing tasks another Console still lists.
  useEffect(() => {
    if (!tracking) return;
    source.current = tracking.tracker.source(
      ['console-host-tasks', tracking.service],
      tracking.service ?? {
        getTask: () => Promise.resolve({ id: '', status: undefined }),
      },
    );
    const release = tracking.tracker.retain(source.current);
    const registrations = owned.current;
    return () => {
      for (const key of registrations.values()) {
        tracking.tracker.untrack(key, owned);
      }
      registrations.clear();
      source.current = undefined;
      release();
    };
  }, [tracking]);

  // Effect necessity: synchronize host props to the external poller after commit.
  // Diff each list, including an empty list, so retained tasks keep their poll.
  useEffect(() => {
    if (!tracking || !source.current) return;
    const currentSource = source.current;
    const registrations = owned.current;
    const listed = new Set<string>();
    for (const task of tasks ?? []) {
      listed.add(task.id);
      if (!registrations.has(task.id)) {
        registrations.set(
          task.id,
          tracking.tracker.track(task, currentSource, undefined, 'tool', owned),
        );
      }
    }
    for (const [id, key] of registrations) {
      if (!listed.has(id)) {
        tracking.tracker.untrack(key, owned);
        registrations.delete(id);
      }
    }
  }, [tracking, tasks]);
}
