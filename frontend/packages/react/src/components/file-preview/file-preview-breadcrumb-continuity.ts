import { createContext, useMemo } from 'react';

export interface BreadcrumbLayout {
  hiddenCount: number;
  rootHidden: boolean;
  overflowing: boolean;
}

export interface BreadcrumbSnapshot {
  parent: string;
  title: string;
  headerWidth: number;
  layout: BreadcrumbLayout;
}

/** One selection's layout, shared only by previews in the same directory. */
export const BreadcrumbContinuity = createContext<{
  current?: BreadcrumbSnapshot;
} | null>(null);

export function useBreadcrumbContinuity(scope: string, uri: string | null) {
  const parent = uri?.slice(0, uri.lastIndexOf('/'));
  return useMemo<{ current?: BreadcrumbSnapshot }>(() => ({}), [scope, parent]);
}
