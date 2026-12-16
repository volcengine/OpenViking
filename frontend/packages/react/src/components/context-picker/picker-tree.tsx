import { Button, Input, Checkbox } from '@arco-design/web-react';
import {
  createContext,
  useContext,
  useCallback,
  useRef,
  type RefObject,
} from 'react';

import CloseIcon from '../../../../icons/svg/viking-bot/remove.svg?react';

import { CheckIcon } from '../../icons/index.js';
import SearchIcon from '../../../../icons/svg/scope-switcher/search.svg?react';
import { FileTree } from '../file-tree/index.js';
import type { FileTreeHandle, FileTreeEntryRow } from '../file-tree/types.js';
import { normalizeUri } from './selection.js';
import type { ContextPickerProps, PickerPanelProps } from './types.js';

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
  const focusSearch = useCallback(
    (control: { dom?: HTMLInputElement | null } | null) => {
      const node = control?.dom ?? null;
      input.current = node;
      node?.focus();
    },
    [],
  );
  const selectedIds = rows
    .filter(
      (row) => row.kind === 'entry' && selected.has(normalizeUri(row.uri)),
    )
    .map((row) => row.id);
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
      <PickerRows.Provider
        value={{
          selected,
          select,
          blocked,
          multiple,
          Trailing: props.slots?.rowTrailing,
        }}
      >
        <FileTree
          ref={tree}
          rows={rows}
          rootOrder={props.rootOrder}
          treeLoading={props.treeLoading}
          aria-label={props.title ?? searchLabel}
          {...(multiple
            ? { selectedKeys: selectedIds }
            : { selectedKey: selectedIds[0] })}
          onRowSelect={blocked || !props.onChange ? undefined : select}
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
          getRowAttributes={(row) => ({
            'aria-label': row.kind === 'entry' ? row.name : undefined,
            'aria-disabled':
              blocked || (row.kind === 'entry' && row.disabled) || undefined,
          })}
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

// Keep slot types stable when the selected set or pending status changes.
interface PickerRowContext {
  selected: ReadonlySet<string>;
  select: (row: FileTreeEntryRow) => void;
  blocked: boolean;
  multiple?: boolean;
  Trailing?: NonNullable<ContextPickerProps['slots']>['rowTrailing'];
}
const PickerRows = createContext<PickerRowContext | null>(null);
function PickerCheck({ row }: { row: FileTreeEntryRow }) {
  const context = useContext(PickerRows);
  if (!context) return null;
  const { selected, select, blocked } = context;
  return row.selectable === false ? null : (
    <Checkbox
      checked={selected.has(normalizeUri(row.uri))}
      disabled={blocked || row.disabled}
      tabIndex={-1}
      className="ov-context-picker__check"
      onClick={(event) => event.stopPropagation()}
      onChange={() => select(row)}
    >
      <span className="ov-context-picker__sr">{row.name}</span>
    </Checkbox>
  );
}
function PickerTrailing({ row }: { row: FileTreeEntryRow }) {
  const context = useContext(PickerRows);
  if (!context) return null;
  const { selected, multiple, Trailing } = context;
  return (
    <>
      {Trailing && <Trailing row={row} />}
      {!multiple && selected.has(normalizeUri(row.uri)) ? (
        <CheckIcon
          className="ov-context-picker__checked"
          width={14}
          height={14}
        />
      ) : null}
    </>
  );
}
