import { useCallback, useEffect, useMemo } from 'react';
import type { OvRequestOptions } from '../../client/types.js';
import { useTaskTracking } from '../../shared/task-tracking/context.js';
import { isTaskTerminal } from '../../shared/task-tracking/types.js';
import { useStableCallback } from './use-stable-callback.js';

export function useWikiSaveIndexRefresh({
  rootUri,
  requestOptions,
  onIndexed,
}: {
  rootUri: string;
  requestOptions?: OvRequestOptions;
  onIndexed: () => void;
}) {
  const { source, tasks, track } = useTaskTracking({
    scopeKey: rootUri,
    requestOptions,
  });
  const { ids: tracked } = useMemo(
    () => ({ source, ids: new Set<string>() }),
    [source],
  );
  const refresh = useStableCallback(onIndexed);
  // A queued index can finish after the editor closes or the selected file changes.
  // React to terminal tracker snapshots once and discard keys on scope changes.
  useEffect(() => {
    let indexed = false;
    for (const task of tasks) {
      if (isTaskTerminal(task.status) && tracked.delete(task.key))
        indexed ||= task.status === 'completed';
    }
    if (indexed) refresh();
  }, [refresh, tasks, tracked]);
  return useCallback(
    (id: string) => {
      tracked.add(track({ id }));
    },
    [track, tracked],
  );
}
