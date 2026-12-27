import type { RefObject } from 'react';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import type {
  ContextPickerEntry,
  ContextPickerSlots,
} from '../../../components/context-picker/index.js';

export interface PickerScope {
  client?: OvClient;
  requestOptions?: OvRequestOptions;
  scopeKey?: string;
}

export interface CompilePickerProps {
  mode: 'source' | 'skill' | 'target';
  open?: boolean;
  initial: readonly ContextPickerEntry[];
  scope: PickerScope;
  triggerRef: RefObject<HTMLElement | null>;
  onConfirm: (_items: readonly ContextPickerEntry[]) => void;
  onCancel: () => void;
  onOpenUri?: (_uri: string) => void;
  slots?: ContextPickerSlots;
  question?: string;
}
