import type { ReactElement, ReactNode, RefObject } from 'react';
import type { Locale } from '../../shared/locale.js';
import type {
  FileTreeEntryRow,
  FileTreeOperations,
  FileTreeProps,
} from '../file-tree/types.js';

/** 已选条目；独立于当前可见、分页或搜索结果。Selection independent of visible rows. */
export type ContextPickerEntry = Pick<
  FileTreeEntryRow,
  'uri' | 'name' | 'type'
>;

export interface ContextPickerLabels {
  search?: string;
  selected?: string;
  unselected?: string;
  clearSearch?: string;
  selectedCount?: (count: number) => string;
  cancel?: string;
  confirm?: string;
  empty?: string;
}

export interface ContextPickerConfirmSlotProps {
  button: ReactElement;
}
export interface ContextPickerSlots extends Pick<
  NonNullable<FileTreeProps['slots']>,
  | 'loadingFallback'
  | 'errorFallback'
  | 'emptyFallback'
  | 'fileIcon'
  | 'rowTooltip'
  | 'rowTrailing'
> {
  /** 左下角操作；省略时多选展示已选数量。Lower-left actions or the default count. */
  footerStart?: ReactNode;
  /** 目录框内固定的底部说明，独立于滚动列表。Fixed content below the scrolling results. */
  treeFooter?: ReactNode;
  /** 树之后的补充内容，例如权限状态或上传面板。Content after the tree. */
  content?: ReactNode;
  /** 自定义已选区，传 null 隐藏。Overrides the selection strip, including in multi-select. Pass null to hide it. */
  selection?: ReactNode;
  /** 包装确认按钮，例如增加说明浮层。Wraps the confirm button. */
  confirm?: import('react').ComponentType<ContextPickerConfirmSlotProps>;
}

/** 文件与目录选择弹窗；宿主提供数据并处理请求。The host owns requests and the confirmed value. */
export interface ContextPickerProps extends Pick<
  FileTreeProps,
  'rows' | 'treeLoading' | 'rootOrder'
> {
  title?: string;
  open: boolean;
  /** Controlled selection. Without value the dialog keeps a draft until it closes. */
  value?: readonly ContextPickerEntry[];
  /** Initial selection read once each time the dialog opens. */
  defaultValue?: readonly ContextPickerEntry[];
  onChange?: (value: readonly ContextPickerEntry[]) => void;
  query?: string;
  onQueryChange?: (query: string) => void;
  /** 多选为独立勾选，不关联父子节点。Independent checking without cascading. */
  multiple?: boolean;
  operations?: Pick<FileTreeOperations, 'toggleExpand' | 'loadMore' | 'retry'>;
  /** 请求状态由宿主控制；确认期间阻止重复操作和关闭。Host-owned pending state. */
  loading?: boolean;
  confirming?: boolean;
  disabled?: boolean;
  confirmDisabled?: boolean;
  error?: ReactNode;
  /** 关闭首次自动定位。Disable automatic reveal of the opening selection. */
  autoRevealDisabled?: boolean;
  /** 没有已选条目时，打开后展开并定位到这个目录。Reveals this directory instead. */
  defaultRevealUri?: string;
  locale?: Locale;
  slots?: ContextPickerSlots;
  labels?: ContextPickerLabels;
  onConfirm?: (value: readonly ContextPickerEntry[]) => void;
  onCancel?: () => void;
  onOpenEntry?: (entry: ContextPickerEntry) => void;
  triggerRef?: RefObject<HTMLElement | null>;
  className?: string;
}

/** Resolved by the public dialog or supplied by an embedded, controlled panel. */
export type PickerPanelProps = ContextPickerProps & {
  value: readonly ContextPickerEntry[];
};
