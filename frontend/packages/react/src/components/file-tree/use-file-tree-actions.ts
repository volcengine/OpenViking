import { useTrack } from '../../shared/analytics/use-track.js';
import { useLayoutEffect, useRef } from 'react';

import type {
  FileTreeEntryRow,
  FileTreeErrorRow,
  FileTreeLoadMoreRow,
  FileTreeProps,
} from './types.js';

type ActionProps = Pick<
  FileTreeProps,
  'rows' | 'operations' | 'onRowSelect' | 'onToggleExpand'
>;

/**
 * 把 `operations` 包成带成功通知的回调：同一操作未完成时忽略重复触发，
 * 失败时不触发通知。
 *
 * Wraps `operations` with success notifications: a repeated request for the same
 * pending operation is ignored, and a rejection fires no notification.
 */
export function useFileTreeActions(props: ActionProps) {
  const track = useTrack();
  const pending = useRef(new Map<string, { entry?: FileTreeEntryRow }>());
  const committed = useRef(props);
  // Async completions belong to a committed row, even across remove/reinsert.
  // Keep paging and retry independent: their placeholder disappears on success.
  useLayoutEffect(() => {
    committed.current = props;
    for (const [key, { entry }] of pending.current) {
      if (
        entry &&
        !props.rows.some(
          (row) =>
            row.kind === 'entry' &&
            row.id === entry.id &&
            row.uri === entry.uri &&
            !row.disabled &&
            (key.startsWith('toggle:') || row.selectable !== false),
        )
      )
        pending.current.delete(key);
    }
  }, [props]);
  // Discard outstanding notifications when this tree leaves the DOM.
  useLayoutEffect(() => {
    const operations = pending.current;
    return () => operations.clear();
  }, []);

  const { select, toggleExpand, loadMore, retry } = props.operations ?? {};

  async function run<T>(
    key: string,
    execute: (value: T) => Promise<void>,
    notify: ((value: T) => void) | undefined,
    value: T,
    entry?: FileTreeEntryRow,
  ) {
    if (pending.current.has(key)) return;
    if (key.startsWith('select:')) track('file_tree_entry_select');
    const task = { entry };
    pending.current.set(key, task);
    try {
      await execute(value);
      if (pending.current.get(key) !== task) return;
    } catch {
      return;
    } finally {
      if (pending.current.get(key) === task) pending.current.delete(key);
    }
    notify?.(value);
  }

  return {
    onRowSelect: select
      ? (row: FileTreeEntryRow) =>
          void run(
            `select:${row.id}`,
            select,
            (value) => committed.current.onRowSelect?.(value),
            row,
            row,
          )
      : props.onRowSelect
        ? (row: FileTreeEntryRow) => {
            track('file_tree_entry_select');
            props.onRowSelect?.(row);
          }
        : undefined,
    onToggleExpand: toggleExpand
      ? (row: FileTreeEntryRow) =>
          void (() => {
            if (pending.current.has(`toggle:${row.id}`)) return;
            track(
              row.expanded
                ? 'file_tree_directory_collapse'
                : 'file_tree_directory_expand',
            );
            return run(
              `toggle:${row.id}`,
              toggleExpand,
              (value) => committed.current.onToggleExpand?.(value),
              row,
              row,
            );
          })()
      : props.onToggleExpand
        ? (row: FileTreeEntryRow) => {
            track(
              row.expanded
                ? 'file_tree_directory_collapse'
                : 'file_tree_directory_expand',
            );
            props.onToggleExpand?.(row);
          }
        : undefined,
    onLoadMore: loadMore
      ? (row: FileTreeLoadMoreRow) =>
          void run(`load:${row.id}`, loadMore, undefined, row)
      : undefined,
    onRetry: retry
      ? (row: FileTreeErrorRow) =>
          void run(`retry:${row.id}`, retry, undefined, row)
      : undefined,
  };
}
