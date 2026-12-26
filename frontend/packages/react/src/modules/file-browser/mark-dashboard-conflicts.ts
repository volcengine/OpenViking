import { useLayoutEffect, useRef } from 'react';
import {
  dashboardsEqual,
  type FileBrowserDashboard,
} from './dashboard-model.js';

export function useStableDashboards(
  candidate: ReadonlyMap<string, FileBrowserDashboard>,
) {
  const published = useRef(candidate);
  const stable = dashboardsEqual(published.current, candidate)
    ? published.current
    : candidate;
  useLayoutEffect(() => {
    published.current = stable;
  }, [stable]);
  return stable;
}

export function markDashboardConflicts(
  dashboards: ReadonlyMap<string, FileBrowserDashboard>,
  current: FileBrowserDashboard | undefined,
  searchPresence: (uri: string) => boolean | undefined,
  indexPresence: (uri: string) => boolean | undefined,
  identifyUri: (uri: string) => string,
  resolve: (
    uri: string,
    indexedConflict?: boolean,
  ) => FileBrowserDashboard | undefined,
) {
  const markConflicts = (dashboard: FileBrowserDashboard) => {
    if (dashboard.kind !== 'wiki') return;
    const presence = searchPresence(dashboard.uri);
    const indexed = indexPresence(identifyUri(dashboard.uri));
    dashboard.pendingConflicts =
      presence ??
      (indexed === undefined
        ? dashboard.pendingConflicts
        : resolve(dashboard.uri, indexed)?.pendingConflicts);
  };
  for (const dashboard of dashboards.values()) {
    markConflicts(dashboard);
  }
  if (current) markConflicts(current);
}
