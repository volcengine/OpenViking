import { rowSlots } from './file-tree-row-slots.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { forwardRef, useImperativeHandle, useMemo, useRef } from 'react';

import { orderContextRoots } from '../../shared/context-tree-root-order.js';
import { resolveFileTreeLabels } from './file-tree-labels.js';
import { FileTreeBody } from './file-tree-body.js';
import { handleRowKeyDown } from './file-tree-keyboard.js';
import type { FileTreeRowContext } from './file-tree-row-context.js';
import { FileTreeToolbar } from './file-tree-toolbar.js';
import type {
  FileTreeComponent,
  FileTreeHandle,
  FileTreeProps,
} from './types.js';
import { FILE_TREE_ROW_ATTRIBUTE } from './types.js';
import { useFileTreeActions } from './use-file-tree-actions.js';
import { useFileTreeTrailingFade } from './use-file-tree-trailing-fade.js';

export { splitVikingUri } from '../../shared/viking-uri.js';
export {
  resolveFileTreeInfoKey,
  showsInlineDescription,
} from './file-tree-info.js';
export { resolveInfoCopy } from './file-tree-info-labels.js';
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
const FileTreeView: FileTreeComponent = forwardRef<
  FileTreeHandle,
  FileTreeProps
>(function FileTree(
  {
    rows,
    rootOrder = 'input',
    operations,
    selectedKey,
    selectedKeys,
    rowTrailingPosition = 'viewport-end',
    search,
    refresh,
    treeLoading = false,
    slots,
    labels,
    getRowAttributes,
    expandOnUnselectableClick,
    onRowSelect,
    onToggleExpand,
    onLoadMore,
    onRetry,
    onOpenRetentionSettings,
    onSearch,
    onRefresh,
    className,
    ...rest
  },
  ref,
) {
  useI18nRevision();
  const { loadingFallback, emptyFallback, errorFallback } = slots ?? {};
  const exposure = useExposure('file_tree_show');
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useFileTreeTrailingFade(
    bodyRef,
    rowTrailingPosition === 'viewport-end-scroll',
  );
  const visibleRows = useMemo(
    () => (rootOrder === 'context' ? orderContextRoots(rows) : rows),
    [rootOrder, rows],
  );
  const text = resolveFileTreeLabels(labels);
  const actions = useFileTreeActions({
    operations,
    onRowSelect,
    onToggleExpand,
    onLoadMore,
    onRetry,
    onOpenRetentionSettings,
    onSearch,
    onRefresh,
  });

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

  const ctx: FileTreeRowContext = {
    text,
    infoLabels: text.info,
    selectedKey,
    selectedKeys,
    rowTrailingPosition,
    expandOnUnselectableClick,
    getRowAttributes,
    ...rowSlots(slots),
    ...actions,
    onRowKeyDown: (event, row) =>
      handleRowKeyDown(event, {
        root: rootRef.current,
        row,
        onRowSelect: actions.onRowSelect,
        onToggleExpand: actions.onToggleExpand,
      }),
  };

  return (
    <div
      {...rest}
      ref={(node) => {
        rootRef.current = node;
        exposure?.(node);
      }}
      className={['ov-file-tree', className].filter(Boolean).join(' ')}
    >
      {slots?.toolbar ? (
        <div className="ov-file-tree__toolbar">{slots.toolbar}</div>
      ) : null}
      <FileTreeToolbar
        search={search}
        refresh={refresh}
        text={text}
        refreshing={actions.refreshing}
        onSearch={actions.onSearch}
        onRefresh={actions.onRefresh}
      />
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
});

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
export const FileTree = withMonitoring(FileTreeView, 'FileTree');
