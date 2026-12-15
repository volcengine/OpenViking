import type { CSSProperties, MouseEvent } from 'react';

import { FileTreeChevron } from './file-tree-icons.js';
import type { FileTreeRowContext } from './file-tree-row-context.js';
import type { FileTreeEntryRow } from './types.js';

/** 每一级缩进与祖先连线的宽度。Indent per level, and the guide through it. */
const INDENT = 'var(--ov-ui-file-tree-indent, 20px)';

/** 行按深度缩进。Indents a row by its depth. */
export function rowStyle(depth: number, pinTrailing = false): CSSProperties {
  // Deep padding would constrain sticky content outside the viewport. Use the
  // indentation variable in the row layout when the trailing slot is pinned.
  return {
    paddingLeft: pinTrailing ? '2px' : `calc(2px + ${depth} * ${INDENT})`,
    '--ov-ui-file-tree-row-indent': `calc(${depth} * ${INDENT})`,
  } as CSSProperties;
}

/** 每一级祖先画一条竖线，上下各溢出 1px 让相邻行接上。 */
export function Guides({ depth }: { depth: number }) {
  return (
    <>
      {Array.from({ length: depth }, (_, level) => (
        <span
          key={level}
          aria-hidden="true"
          className="ov-file-tree__guide"
          style={{ left: `calc(10px + ${level} * ${INDENT})` }}
        />
      ))}
    </>
  );
}

export function FileTreeRowToggle({
  row,
  ctx,
  canExpand,
}: {
  row: FileTreeEntryRow;
  ctx: Pick<FileTreeRowContext, 'text' | 'onToggleExpand' | 'renderSpinner'>;
  canExpand: boolean;
}) {
  if (!canExpand) {
    return <span aria-hidden="true" className="ov-file-tree__toggle-spacer" />;
  }

  const { onToggleExpand, renderSpinner, text } = ctx;
  const handleToggle = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onToggleExpand?.(row);
  };

  return (
    <button
      type="button"
      data-role="toggle"
      className="ov-file-tree__toggle"
      aria-label={
        row.expanded
          ? text.collapse.replace('{name}', row.name)
          : text.expand.replace('{name}', row.name)
      }
      tabIndex={-1}
      disabled={!onToggleExpand || row.disabled}
      onClick={handleToggle}
    >
      {row.busy ? (
        (renderSpinner?.() ?? <span className="ov-file-tree__spinner" />)
      ) : (
        <FileTreeChevron open={Boolean(row.expanded)} />
      )}
    </button>
  );
}
