import { Checkbox } from '@arco-design/web-react';
import { createContext, useContext, useSyncExternalStore } from 'react';

import { CheckIcon } from '../../icons/index.js';
import type { FileTreeEntryRow } from '../file-tree/types.js';
import { normalizeUri } from './selection.js';
import type { ContextPickerProps } from './types.js';

export interface SelectionStore {
  subscribe: (listener: () => void) => () => void;
  isSelected: (uri: string) => boolean;
}

// Keep slot types stable and isolate per-row selection checks via external store subscription.
export interface PickerRowContext {
  selectionStore: SelectionStore;
  select: (row: FileTreeEntryRow) => void;
  blocked: boolean;
  multiple?: boolean;
  Trailing?: NonNullable<ContextPickerProps['slots']>['rowTrailing'];
}

export const PickerRows = createContext<PickerRowContext | null>(null);

const noopSubscribe = () => () => {};

function useIsRowSelected(uri: string, store: SelectionStore | undefined) {
  const normalized = normalizeUri(uri);
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.isSelected(normalized) ?? false,
    () => store?.isSelected(normalized) ?? false,
  );
}

export function PickerCheck({ row }: { row: FileTreeEntryRow }) {
  const context = useContext(PickerRows);
  const checked = useIsRowSelected(row.uri, context?.selectionStore);
  if (!context) return null;
  const { select, blocked } = context;
  return row.selectable === false ? null : (
    <Checkbox
      checked={checked}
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

export function PickerTrailing({ row }: { row: FileTreeEntryRow }) {
  const context = useContext(PickerRows);
  const checked = useIsRowSelected(row.uri, context?.selectionStore);
  if (!context) return null;
  const { multiple, Trailing } = context;
  return (
    <>
      {Trailing && <Trailing row={row} />}
      {!multiple && checked ? (
        <CheckIcon
          className="ov-context-picker__checked"
          width={14}
          height={14}
        />
      ) : null}
    </>
  );
}
