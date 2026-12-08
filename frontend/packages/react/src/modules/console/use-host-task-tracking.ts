import { useEffect, useRef } from 'react';
import type { TaskTracker } from '../../shared/task-tracking/tracker.js';
import type { ConsoleTaskTrackingHandle } from './types.js';

export function useHostTaskTracking(
  tracker: TaskTracker,
  onTaskTrackingChange?: (
    handle: ConsoleTaskTrackingHandle | undefined,
  ) => void,
) {
  // Effect necessity: the host needs the scheduler's handle to register tasks whose
  // progress it owns; the handle only exists after the tracker is provided, and must be
  // withdrawn when that owner goes away.
  // 必要性：宿主需要调度句柄来登记自己维护进度的任务；句柄只在 tracker 就绪后存在，
  // 提供方消失时必须撤回。
  const trackingRef = useRef(onTaskTrackingChange);
  trackingRef.current = onTaskTrackingChange;
  useEffect(() => {
    if (!trackingRef.current) {
      return;
    }
    // identity 不含 tracker 本身：它是每个 tracker 内稳定的固定来源。
    // The identity excludes the tracker itself: this is a fixed source within each tracker.
    const source = tracker.source(['console-host-uploads'], {
      getTask: () => Promise.resolve({ id: '', status: undefined }),
    });
    const release = tracker.retain(source);
    trackingRef.current({
      track: (reference) => tracker.track(reference, source, undefined, 'host'),
      update: (key, snapshot) => tracker.update(key, snapshot),
      untrack: (key) => tracker.untrack(key),
    });
    return () => {
      trackingRef.current?.(undefined);
      release();
    };
  }, [tracker]);
}
