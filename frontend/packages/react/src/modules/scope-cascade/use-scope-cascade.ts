import { useMonitoringBinding } from '../../shared/monitoring/context.js';
import { useTrack } from '../../shared/analytics/use-track.js';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createScopeController } from './controller.js';
import type {
  ScopeCascadeApi,
  ScopeCascadeLevel,
  ScopeCascadeProps,
} from './types.js';

/** Creates a stable coordinator without subscribing the caller to its data. */
export function useScopeCascade(
  { loadLibraries, loadSpaces, loadUsers }: ScopeCascadeApi,
  onSelectionChange?: ScopeCascadeProps['onSelectionChange'],
) {
  const monitoring = useMonitoringBinding();
  const track = useTrack();
  const userSelected = useRef(false);
  const notify = useRef(onSelectionChange);
  notify.current = onSelectionChange;
  const [instance] = useState(() =>
    createScopeController(
      (selection) => {
        if (selection && userSelected.current) {
          track('scope_cascade_selection_complete');
          userSelected.current = false;
        }
        notify.current?.(selection);
      },
      () => {
        userSelected.current = true;
      },
      monitoring,
    ),
  );
  // Synchronize this instance with its host API adapters. Requests must run after
  // commit and restart when adapters change, including authentication changes.
  // Cleanup aborts all requests; controller guards also ignore stale completions.
  useEffect(() => {
    userSelected.current = false;
    return instance.start({ loadLibraries, loadSpaces, loadUsers });
  }, [instance, loadLibraries, loadSpaces, loadUsers]);
  return instance.controller;
}

/** Call in a leaf, never aggregate all three subscriptions in the root. */
export function useScopeCascadeLevel(level: ScopeCascadeLevel) {
  return useSyncExternalStore(level.subscribe, level.getSnapshot);
}
