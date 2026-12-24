import { useTrack } from '../../shared/analytics/use-track.js';
import { useLayoutEffect, useMemo, useRef } from 'react';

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

  const hasSelect = Boolean(props.operations?.select || props.onRowSelect);
  const hasToggleExpand = Boolean(
    props.operations?.toggleExpand || props.onToggleExpand,
  );
  const hasLoadMore = Boolean(props.operations?.loadMore);
  const hasRetry = Boolean(props.operations?.retry);

  return useMemo(() => {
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
      onRowSelect: hasSelect
        ? (row: FileTreeEntryRow) => {
            const latest = committed.current;
            const execute = latest.operations?.select;
            if (execute) {
              void run(
                `select:${row.id}`,
                execute,
                (value) => committed.current.onRowSelect?.(value),
                row,
                row,
              );
              return;
            }
            if (latest.onRowSelect) {
              track('file_tree_entry_select');
              latest.onRowSelect(row);
            }
          }
        : undefined,
      onToggleExpand: hasToggleExpand
        ? (row: FileTreeEntryRow) => {
            const latest = committed.current;
            const execute = latest.operations?.toggleExpand;
            if (execute) {
              if (pending.current.has(`toggle:${row.id}`)) return;
              track(
                row.expanded
                  ? 'file_tree_directory_collapse'
                  : 'file_tree_directory_expand',
              );
              void run(
                `toggle:${row.id}`,
                execute,
                (value) => committed.current.onToggleExpand?.(value),
                row,
                row,
              );
              return;
            }
            if (latest.onToggleExpand) {
              track(
                row.expanded
                  ? 'file_tree_directory_collapse'
                  : 'file_tree_directory_expand',
              );
              latest.onToggleExpand(row);
            }
          }
        : undefined,
      onLoadMore: hasLoadMore
        ? (row: FileTreeLoadMoreRow) => {
            const execute = committed.current.operations?.loadMore;
            if (execute) void run(`load:${row.id}`, execute, undefined, row);
          }
        : undefined,
      onRetry: hasRetry
        ? (row: FileTreeErrorRow) => {
            const execute = committed.current.operations?.retry;
            if (execute) void run(`retry:${row.id}`, execute, undefined, row);
          }
        : undefined,
    };
  }, [hasSelect, hasToggleExpand, hasLoadMore, hasRetry, track]);
}
