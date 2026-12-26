import type { ReactElement, Ref } from 'react';
import { useRowSlots } from './file-tree-row-slots.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import {
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  type KeyboardEvent,
} from 'react';

import { orderContextRoots } from '../../shared/context-tree-root-order.js';
import { resolveFileTreeLabels } from './file-tree-labels.js';
import { FileTreeBody } from './file-tree-body.js';
import { handleRowKeyDown } from './file-tree-keyboard.js';
import type {
  FileTreeRowAttributes,
  FileTreeRowContext,
} from './file-tree-row-context.js';
import type {
  FileTreeComponent,
  FileTreeHandle,
  FileTreeProps,
} from './types.js';
import { FILE_TREE_ROW_ATTRIBUTE } from './types.js';
import { useFileTreeActions } from './use-file-tree-actions.js';
import { useFileTreeTrailingFade } from './use-file-tree-trailing-fade.js';

export { FILE_TREE_ROW_ATTRIBUTE } from './types.js';
export type {
  FileTreeChildRow,
  FileTreeComponent,
  FileTreeEmptyRow,
  FileTreeEntryRow,
  FileTreeErrorRow,
  FileTreeHandle,
  FileTreeInfoKey,
  FileTreeInfoLabels,
  FileTreeLabels,
  FileTreeLoadingRow,
  FileTreeLoadMoreRow,
  FileTreeOperations,
  FileTreeProps,
  FileTreeRow,
  FileTreeRowBase,
  FileTreeSlots,
  FileTreeRowTooltip,
  FileTreeRowSlotProps,
  FileTreeIconSlotProps,
  FileTreeDirectoryIconSlotProps,
} from './types.js';

/** 按行 id 找到行元素。Finds a row element by id. */
function findRow(root: HTMLElement | null, id: string) {
  return (
    root?.querySelector<HTMLElement>(
      `[${FILE_TREE_ROW_ATTRIBUTE}="${CSS.escape(id)}"]`,
    ) ?? null
  );
}

/**
 * 目录树。宿主把树状态展平成有序行列表传进来，组件负责渲染、键盘交互，
 * 并在操作成功后通知。
 *
 * A file tree. The host flattens its tree state into an ordered row list; the
 * component renders it, handles keyboard interaction and reports successful
 * operations.
 */
export type InternalFileTreeProps = FileTreeProps & {
  rootOrder?: 'input' | 'context';
  rowTrailingPosition?: 'row-end' | 'viewport-end' | 'viewport-end-scroll';
  expandOnUnselectableClick?: boolean;
  getRowAttributes?: FileTreeRowAttributes;
};

type InternalFileTreeComponent = (
  props: InternalFileTreeProps & { ref?: Ref<FileTreeHandle> },
) => ReactElement | null;

const FileTreeView: InternalFileTreeComponent = function FileTree({
  ref,
  rows,
  rootOrder = 'input',
  operations,
  selectedKey,
  selectedKeys,
  rowTrailingPosition = 'viewport-end-scroll',
  treeLoading = false,
  slots,
  labels,
  getRowAttributes,
  expandOnUnselectableClick,
  onRowSelect,
  onToggleExpand,
  className,
  ...rest
}: InternalFileTreeProps & { ref?: Ref<FileTreeHandle> }) {
  const i18nRevision = useI18nRevision();
  const { loadingFallback, emptyFallback, errorFallback } = slots ?? {};
  const exposure = useExposure('file_tree_show');
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useFileTreeTrailingFade(
    bodyRef,
    rowTrailingPosition === 'viewport-end-scroll' &&
      Boolean(slots?.rowTrailing),
  );
  const visibleRows = useMemo(
    () => (rootOrder === 'context' ? orderContextRoots(rows) : rows),
    [rootOrder, rows],
  );
  const text = useMemo(() => {
    void i18nRevision;
    return resolveFileTreeLabels(labels);
  }, [labels, i18nRevision]);
  const actions = useFileTreeActions({
    rows,
    operations,
    onRowSelect,
    onToggleExpand,
  });
  const slotRenderers = useRowSlots(slots);
  const onRowKeyDown = useCallback(
    (
      event: KeyboardEvent<HTMLDivElement>,
      row: Parameters<FileTreeRowContext['onRowKeyDown']>[1],
    ) =>
      handleRowKeyDown(event, {
        root: rootRef.current,
        row,
        onRowSelect: actions.onRowSelect,
        onToggleExpand: actions.onToggleExpand,
      }),
    [actions.onRowSelect, actions.onToggleExpand],
  );

  useImperativeHandle(
    ref,
    () => ({
      getRowElement: (id) => findRow(rootRef.current, id),
      scrollToRow: (id, options) => {
        const element = findRow(rootRef.current, id);
        if (!element) {
          return false;
        }
        element.scrollIntoView({ block: 'nearest', ...options });
        return true;
      },
    }),
    [],
  );

  const ctx = useMemo<FileTreeRowContext>(
    () => ({
      text,
      infoLabels: text.info,
      rowTrailingPosition,
      expandOnUnselectableClick,
      getRowAttributes,
      ...slotRenderers,
      ...actions,
      onRowKeyDown,
    }),
    [
      text,
      rowTrailingPosition,
      expandOnUnselectableClick,
      getRowAttributes,
      slotRenderers,
      actions,
      onRowKeyDown,
    ],
  );

  return (
    <div
      {...rest}
      ref={(node) => {
        rootRef.current = node;
        exposure?.(node);
      }}
      className={['ov-file-tree', className].filter(Boolean).join(' ')}
    >
      <div
        role="tree"
        aria-multiselectable={selectedKeys ? true : undefined}
        aria-label={rest['aria-label']}
        className="ov-file-tree__body"
        data-trailing-position={rowTrailingPosition}
        ref={bodyRef}
      >
        <FileTreeBody
          rows={visibleRows}
          selectedKey={selectedKey}
          selectedKeys={selectedKeys}
          treeLoading={treeLoading}
          text={text}
          loadingFallback={loadingFallback}
          errorFallback={errorFallback}
          emptyFallback={emptyFallback}
          ctx={ctx}
        />
      </div>
    </div>
  );
};

export const InternalFileTree: InternalFileTreeComponent = withMonitoring(
  FileTreeView,
  'FileTree',
);

/**
 * 静态树用同一子路径的 toFileTreeRows 转换，异步分页用完整 rows。单选传 selectedKey，多选传 selectedKeys。
 * Use URI-based rows for a static tree. Supply visible rows for lazy loading.
 *
 * @example
 * ```tsx
 * import { FileTree, toFileTreeRows } from '@openviking/react/components/file-tree'
 * import '@openviking/react/components/file-tree/style.css'
 *
 * function Demo() {
 *   return <FileTree rows={toFileTreeRows([{ uri: 'viking://resources/a.txt' }])} />
 * }
 * ```
 */
export const FileTree: FileTreeComponent = InternalFileTree;
