import { useMemo } from 'react';
import { findSelectedRowId } from './fs-uri.js';
import type { useFsTree } from './use-fs-tree.js';

export function useSelectedRowId(
  rows: ReturnType<typeof useFsTree>['rows'],
  activeUri: string | null,
  identifyUri: ReturnType<typeof useFsTree>['identifyUri'],
): string | null {
  return useMemo(
    () => findSelectedRowId(rows, activeUri, identifyUri),
    [rows, activeUri, identifyUri],
  );
}
