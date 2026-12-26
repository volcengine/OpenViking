import type { ReactElement, ReactNode, RefObject } from 'react';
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
  /** 树之后的补充内容，例如权限状态或上传面板。Content after the tree. */
  content?: ReactNode;
  /** 自定义已选区，传 null 隐藏。Overrides the selection strip, including in multi-select. Pass null to hide it. */
  selection?: ReactNode;
  /** 包装确认按钮，例如增加说明浮层。Wraps the confirm button. */
  confirm?: import('react').ComponentType<ContextPickerConfirmSlotProps>;
}

/** 文件与目录选择弹窗；宿主提供数据并处理请求。The host owns requests and the confirmed value. */
interface ContextPickerBaseProps extends Pick<
  FileTreeProps,
  'rows' | 'treeLoading'
> {
  /** 弹窗标题，省略时使用内置文案。Dialog title. */
  title?: string;
  /** 显示弹窗。确认或取消后由宿主设为 false。The host controls visibility. */
  open: boolean;
  /** 传入后由宿主回写选择。Controlled selection. Omit to stage changes locally. */
  value?: readonly ContextPickerEntry[];
  /** Initial selection read once each time the dialog opens. */
  defaultValue?: readonly ContextPickerEntry[];
  /** 选择变化时回传当前列表。传 value 时在这里回写，否则组件暂存选择。Write back controlled selections here. */
  onChange?: (value: readonly ContextPickerEntry[]) => void;
  /** 当前搜索文本，配合 onQueryChange 使用。Controlled search text. */
  query?: string;
  /** 提供后显示搜索框，宿主更新 query 和 rows。Enables host-owned search. */
  onQueryChange?: (query: string) => void;
  /** 多选为独立勾选，不关联父子节点。Independent checking without cascading. */
  multiple?: boolean;
  /** 按需加载子项、翻页和重试。Optional tree operations. */
  operations?: Pick<FileTreeOperations, 'toggleExpand' | 'loadMore' | 'retry'>;
  /** 请求状态由宿主控制；确认期间阻止重复操作和关闭。Host-owned pending state. */
  loading?: boolean;
  /** 确认期间阻止重复操作与关闭。Locks the picker during confirmation. */
  confirming?: boolean;
  /** 展示宿主提供的错误内容。Host-provided error content. */
  error?: ReactNode;
  /** 没有已选条目时，打开后展开并定位到这个目录。Reveals this directory instead. */
  defaultRevealUri?: string;
  rootOrder?: 'input' | 'context';
  /** 自定义目录行、确认区或异常展示。Overrides for rows, confirmation and errors. */
  slots?: ContextPickerSlots;
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: ContextPickerLabels;
  /** 确认时收到选中条目，宿主保存并关闭弹窗。省略时默认按钮禁用。Save the selection and close the picker. */
  onConfirm?: (value: readonly ContextPickerEntry[]) => void | Promise<void>;
  /** 取消或请求关闭时触发。宿主关闭弹窗并保留上次已确认值。Close without saving changes. */
  onCancel: () => void;
  /** 点击已选条目时打开资源，区别于确认。Open a selected resource without confirming. */
  onOpenEntry?: (entry: ContextPickerEntry) => void;
  /** 关闭后用于恢复焦点的触发元素。Focus target after dismissal. */
  triggerRef?: RefObject<HTMLElement | null>;
  /** 附加样式类。Additional CSS class. */
  className?: string;
}

/** 默认暂存选择。受控选择和搜索均须回写。The picker stages selection unless controlled. Pair each controlled value with its writer. */
export type ContextPickerProps = ContextPickerBaseProps &
  (
    | { value?: never }
    | {
        value: readonly ContextPickerEntry[];
        defaultValue?: never;
        onChange: (value: readonly ContextPickerEntry[]) => void;
      }
  ) &
  (
    | { query?: never; onQueryChange?: never }
    | { query: string; onQueryChange: (query: string) => void }
  );

/** Resolved by the public dialog or supplied by an embedded, controlled panel. */
export type PickerPanelProps = ContextPickerBaseProps & {
  value: readonly ContextPickerEntry[];
};
