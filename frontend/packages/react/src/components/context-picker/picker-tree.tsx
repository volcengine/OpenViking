import { Button, Input } from '@arco-design/web-react';
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject,
} from 'react';

import CloseIcon from '../../../../icons/svg/viking-bot/remove.svg?react';
import SearchIcon from '../../../../icons/svg/scope-switcher/search.svg?react';
import { InternalFileTree } from '../file-tree/file-tree.js';
import type {
  FileTreeEntryRow,
  FileTreeHandle,
  FileTreeRow,
} from '../file-tree/types.js';
import {
  PickerCheck,
  PickerRows,
  PickerTrailing,
  type PickerRowContext,
  type SelectionStore,
} from './picker-row-slots.js';
import { normalizeUri } from './selection.js';
import type { PickerPanelProps } from './types.js';

export function PickerTree({
  props,
  selected,
  select,
  blocked,
  stopReveal,
  tree,
  searchLabel,
  emptyLabel,
  clearLabel,
}: {
  props: PickerPanelProps;
  selected: ReadonlySet<string>;
  select: (row: FileTreeEntryRow) => void;
  blocked: boolean;
  stopReveal: () => void;
  tree: RefObject<FileTreeHandle | null>;
  searchLabel: string;
  emptyLabel: string;
  clearLabel: string;
}) {
  const { rows, multiple, operations, onQueryChange, query = '' } = props;
  const input = useRef<HTMLInputElement>(null);
  const selectedRef = useRef(selected);
  const selectRef = useRef(select);
  const listenersRef = useRef(new Set<() => void>());

  useLayoutEffect(() => {
    selectRef.current = select;
  }, [select]);

  useLayoutEffect(() => {
    selectedRef.current = selected;
    for (const listener of listenersRef.current) {
      listener();
    }
  }, [selected]);

  const selectionStore = useMemo<SelectionStore>(
    () => ({
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => listenersRef.current.delete(listener);
      },
      isSelected: (uri) => selectedRef.current.has(uri),
    }),
    [],
  );

  const stableSelect = useCallback((row: FileTreeEntryRow) => {
    selectRef.current(row);
  }, []);

  const focusSearch = useCallback(
    (control: { dom?: HTMLInputElement | null } | null) => {
      const node = control?.dom ?? null;
      input.current = node;
      node?.focus();
    },
    [],
  );

  const getRowAttributes = useCallback(
    (row: FileTreeRow) => ({
      'aria-label': row.kind === 'entry' ? row.name : undefined,
      'aria-disabled':
        blocked || (row.kind === 'entry' && row.disabled) || undefined,
    }),
    [blocked],
  );

  const rowContext = useMemo<PickerRowContext>(
    () => ({
      selectionStore,
      select: stableSelect,
      blocked,
      multiple,
      Trailing: props.slots?.rowTrailing,
    }),
    [selectionStore, stableSelect, blocked, multiple, props.slots?.rowTrailing],
  );

  const selectedIds = useMemo(
    () =>
      rows
        .filter(
          (row) => row.kind === 'entry' && selected.has(normalizeUri(row.uri)),
        )
        .map((row) => row.id),
    [rows, selected],
  );

  return (
    <div
      className="ov-context-picker__tree-panel"
      onPointerDownCapture={stopReveal}
      onKeyDownCapture={stopReveal}
      onWheelCapture={stopReveal}
      onTouchMoveCapture={stopReveal}
    >
      {onQueryChange ? (
        <Input
          ref={focusSearch}
          type="search"
          prefix={<SearchIcon width={14} height={14} />}
          suffix={
            query ? (
              <Button
                type="text"
                aria-label={clearLabel}
                className="ov-context-picker__clear"
                disabled={blocked}
                onClick={() => {
                  stopReveal();
                  onQueryChange('');
                  input.current?.focus();
                }}
              >
                <CloseIcon width={12} height={12} aria-hidden="true" />
              </Button>
            ) : undefined
          }
          aria-label={searchLabel}
          placeholder={searchLabel}
          value={query}
          disabled={blocked}
          onChange={(value) => {
            stopReveal();
            onQueryChange(value);
          }}
        />
      ) : null}
      <PickerRows.Provider value={rowContext}>
        <InternalFileTree
          ref={tree}
          rows={rows}
          rootOrder={props.rootOrder}
          treeLoading={props.treeLoading}
          aria-label={props.title ?? searchLabel}
          {...(multiple
            ? { selectedKeys: selectedIds }
            : { selectedKey: selectedIds[0] })}
          onRowSelect={blocked || !props.onChange ? undefined : stableSelect}
          operations={
            blocked
              ? undefined
              : {
                  retry: operations?.retry
                    ? (row) => {
                        stopReveal();
                        return operations.retry!(row);
                      }
                    : undefined,
                  toggleExpand: operations?.toggleExpand
                    ? (row) => {
                        stopReveal();
                        return operations.toggleExpand!(row);
                      }
                    : undefined,
                  loadMore: operations?.loadMore
                    ? (row) => {
                        stopReveal();
                        return operations.loadMore!(row);
                      }
                    : undefined,
                }
          }
          getRowAttributes={getRowAttributes}
          slots={{
            fileIcon: props.slots?.fileIcon,
            rowTooltip: props.slots?.rowTooltip,
            loadingFallback: props.slots?.loadingFallback,
            errorFallback: props.slots?.errorFallback,
            emptyFallback: props.slots?.emptyFallback ?? emptyLabel,
            rowLeading: multiple ? PickerCheck : undefined,
            rowTrailing: PickerTrailing,
          }}
        />
      </PickerRows.Provider>
    </div>
  );
}
