import type { KeyboardEvent } from 'react';

import { FILE_TREE_ROW_ATTRIBUTE } from './types.js';
import type { FileTreeEntryRow } from './types.js';

/** 按 DOM 顺序取出可聚焦的行元素。Focusable row elements, in DOM order. */
function visibleRows(root: HTMLElement | null) {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      `[${FILE_TREE_ROW_ATTRIBUTE}][tabindex]`,
    ),
  );
}

/**
 * 树行的键盘语义：上下移动焦点，左右展开折叠，回车与空格选中。
 *
 * Keyboard semantics for a row: up/down move focus, left/right collapse and
 * expand, Enter and Space select.
 */
export function handleRowKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  {
    root,
    row,
    onRowSelect,
    onToggleExpand,
  }: {
    root: HTMLElement | null;
    row: FileTreeEntryRow;
    onRowSelect?: (row: FileTreeEntryRow) => void;
    onToggleExpand?: (row: FileTreeEntryRow) => void;
  },
) {
  // Only handle row shortcuts when the treeitem itself owns focus so nested
  // interactive controls (such as trailing action buttons) keep Enter/Space.
  if (event.target !== event.currentTarget) return;

  const isDirectory = row.type === 'directory';
  const expanded = Boolean(row.expanded);
  const canToggle =
    isDirectory &&
    row.hasChildren !== false &&
    !row.disabled &&
    Boolean(onToggleExpand);

  switch (event.key) {
    case 'ArrowDown':
    case 'ArrowUp': {
      event.preventDefault();
      const rows = visibleRows(root);
      const index = rows.indexOf(event.currentTarget);
      if (index === -1) return;
      rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
      return;
    }
    case 'ArrowRight':
      if (canToggle && !expanded) {
        event.preventDefault();
        onToggleExpand?.(row);
      }
      return;
    case 'ArrowLeft':
      if (canToggle && expanded) {
        event.preventDefault();
        onToggleExpand?.(row);
      }
      return;
    case 'Enter':
    case ' ':
      event.preventDefault();
      if (!row.disabled && row.selectable !== false) onRowSelect?.(row);
      return;
    default:
      return;
  }
}
