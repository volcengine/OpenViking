import type { MouseEvent } from 'react';
import type { FileTreeRowContext } from './file-tree-row-context.js';
import type { FileTreeEntryRow } from './types.js';

export function selectEntryRow(
  event: MouseEvent<HTMLDivElement>,
  row: FileTreeEntryRow,
  canExpand: boolean,
  { expandOnUnselectableClick, onToggleExpand, onSelect }: FileTreeRowContext,
) {
  if (
    (event.target as HTMLElement).closest('[data-role="toggle"]') ||
    row.disabled
  )
    return;
  if (row.selectable !== false) onSelect?.(row);
  else if (expandOnUnselectableClick && canExpand) onToggleExpand?.(row);
}
