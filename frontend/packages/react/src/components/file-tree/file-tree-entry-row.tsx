import { Popover } from '@arco-design/web-react';
import { type MouseEvent, useRef, useState } from 'react';

import {
  FileTreeChevron,
  FileTreeFileIcon,
  FileTreeFolderIcon,
} from './file-tree-icons.js';
import { FileTreeEntryLabel } from './file-tree-entry-label.js';

import { resolveFileTreeInfoCopy } from './file-tree-info-tooltip.js';
import { FileTreeTooltipContent } from './file-tree-tooltip-surface.js';
import type { FileTreeRowContext } from './file-tree-row-context.js';
import { Guides, rowStyle } from './file-tree-row-shared.js';
import type { FileTreeEntryRow } from './types.js';
import { FILE_TREE_ROW_ATTRIBUTE } from './types.js';

/**
 * 一条条目行：展开箭头、图标、名称、行内说明、行尾指示器与悬停浮层。
 *
 * One entry row: chevron, icon, name, inline description, the row-end indicator
 * and the hover tooltip.
 */
export function FileTreeRowView({
  row,
  ctx,
}: {
  row: FileTreeEntryRow;
  ctx: FileTreeRowContext;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [trailingHovered, setTrailingHovered] = useState(false);
  const {
    text,
    selectedId,
    getRowAttributes,
    renderRowTrailing,
    renderRowTooltip,
    renderRowIcon,
    expandOnUnselectableClick,
    onSelect,
    onToggleExpand,
    onOpenRetentionSettings,
    onRowKeyDown,
  } = ctx;

  const isDirectory = row.type === 'directory';
  const canExpand = isDirectory && row.hasChildren !== false;
  const isExpanded = Boolean(row.expanded);
  const isSelected = ctx.selectedIds?.includes(row.id) ?? selectedId === row.id;
  const pinTrailing = ctx.rowTrailingPosition === 'viewport-end';
  const extra = getRowAttributes?.(row) ?? {};
  const {
    className: extraClassName,
    style: extraStyle,
    title = row.name,
    ...extraAttributes
  } = extra;
  const trailing = renderRowTrailing?.(row) ?? null;
  const customTooltip = renderRowTooltip?.(row);
  const hasTooltip = renderRowTooltip
    ? customTooltip !== null &&
      customTooltip !== undefined &&
      customTooltip !== false
    : resolveFileTreeInfoCopy(row, ctx.infoLabels) !== null;

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    // 点展开箭头时不再冒泡触发选中。The chevron handles its own click.
    if ((event.target as HTMLElement).closest('[data-role="toggle"]')) {
      return;
    }
    if (row.disabled) {
      return;
    }
    // 不可选行默认忽略点击；引用面板等开启开关的场景切换展开，给出反馈。
    if (row.selectable === false) {
      if (expandOnUnselectableClick && canExpand) {
        onToggleExpand?.(row);
      }
      return;
    }
    onSelect?.(row);
  };

  const handleToggle = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onToggleExpand?.(row);
  };

  const rowNode = (
    <div
      role="treeitem"
      tabIndex={0}
      aria-level={row.depth + 1}
      aria-selected={row.selectable === false ? undefined : isSelected}
      aria-expanded={canExpand ? isExpanded : undefined}
      aria-disabled={row.disabled || undefined}
      title={hasTooltip ? undefined : title}
      {...extraAttributes}
      {...{ [FILE_TREE_ROW_ATTRIBUTE]: row.id }}
      className={['ov-file-tree__row', extraClassName]
        .filter(Boolean)
        .join(' ')}
      data-selected={isSelected || undefined}
      data-disabled={row.disabled || undefined}
      data-kind={row.kind}
      data-trailing-position={ctx.rowTrailingPosition}
      style={{ ...rowStyle(row.depth, pinTrailing), ...extraStyle }}
      onClick={handleClick}
      onKeyDown={(event) => onRowKeyDown(event, row)}
    >
      {/* 每一级祖先画一条竖线，上下各溢出 1px 让相邻行接上。 */}
      <Guides depth={row.depth} />

      {canExpand ? (
        <button
          type="button"
          data-role="toggle"
          className="ov-file-tree__toggle"
          aria-label={
            isExpanded
              ? text.collapse.replace('{name}', row.name)
              : text.expand.replace('{name}', row.name)
          }
          tabIndex={-1}
          disabled={!onToggleExpand || row.disabled}
          onClick={handleToggle}
        >
          {row.busy ? (
            (ctx.renderSpinner?.() ?? (
              <span className="ov-file-tree__spinner" />
            ))
          ) : (
            <FileTreeChevron open={isExpanded} />
          )}
        </button>
      ) : (
        <span aria-hidden="true" className="ov-file-tree__toggle-spacer" />
      )}

      {ctx.renderRowLeading?.(row)}
      <span className="ov-file-tree__icon-slot">
        {isDirectory ? (
          <FileTreeFolderIcon open={isExpanded} />
        ) : (
          (renderRowIcon?.(row) ?? <FileTreeFileIcon />)
        )}
      </span>

      <FileTreeEntryLabel
        row={row}
        infoLabels={ctx.infoLabels}
        sharedLabel={text.shared}
        systemLabel={text.system}
      />

      {row.busy && !canExpand ? (
        <span className="ov-file-tree__spinner" />
      ) : null}

      {row.expiresAt ? (
        <span className="ov-file-tree__expiry">
          {onOpenRetentionSettings ? (
            <button
              type="button"
              className="ov-file-tree__expiry-action"
              onClick={(event) => {
                event.stopPropagation();
                onOpenRetentionSettings(row.uri);
              }}
            >
              {row.expiresAt}
            </button>
          ) : (
            row.expiresAt
          )}
        </span>
      ) : null}

      {row.levelLabel ? (
        <span className="ov-file-tree__level">{row.levelLabel}</span>
      ) : null}
      {trailing ? (
        <span
          className="ov-file-tree__trailing"
          title=""
          onMouseEnter={() => setTrailingHovered(true)}
          onMouseLeave={() => setTrailingHovered(false)}
        >
          {trailing}
        </span>
      ) : null}
      <span
        className="ov-file-tree__popover-anchor-container"
        aria-hidden="true"
      >
        <span ref={anchorRef} className="ov-file-tree__popover-anchor" />
      </span>
    </div>
  );

  if (!hasTooltip) {
    return rowNode;
  }

  const tooltipContent = (
    <FileTreeTooltipContent
      row={row}
      infoLabels={ctx.infoLabels}
      renderRowTooltip={renderRowTooltip}
    />
  );

  // 悬停延迟、翻面与 portal 都由 Popover 负责：它渲染到 body，因此不会被树的
  // `overflow` 裁掉；方位固定在右侧，与设计稿一致。
  return (
    <Popover
      escToClose
      className={renderRowTooltip ? undefined : 'ov-file-tree__info-popover'}
      style={
        renderRowTooltip
          ? undefined
          : { maxWidth: 'min(480px, calc(100vw - 16px))' }
      }
      content={tooltipContent}
      position="right"
      trigger="hover"
      triggerProps={{
        showArrow: !renderRowTooltip,
        // Trigger measures the mounted row, including its sticky anchor.
        getTargetDOMNode: () => anchorRef.current!,
      }}
      popupVisible={popoverOpen && !trailingHovered}
      onVisibleChange={setPopoverOpen}
    >
      {rowNode}
    </Popover>
  );
}
