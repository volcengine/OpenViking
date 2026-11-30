import type {
  BreadcrumbLayout,
  BreadcrumbSnapshot,
} from './file-preview-breadcrumb-continuity.js';

// The breadcrumb CSS caps the label only. The slash always takes its own space.
const MAX_ANCESTOR_LABEL_WIDTH = 172;
const MAX_COMPACT_ANCESTOR_LABEL_WIDTH = 160;
/** 溢出后「…」按钮占用的宽度。 */
const OVERFLOW_BUTTON_WIDTH = 36;
const MIN_SIBLING_TITLE_WIDTH = 72;

interface AncestorWidth {
  label: number;
  separator: number;
}

function getAncestorWidth(width: AncestorWidth, overflowing: boolean) {
  const maxLabelWidth = overflowing
    ? MAX_COMPACT_ANCESTOR_LABEL_WIDTH
    : MAX_ANCESTOR_LABEL_WIDTH;
  return Math.min(width.label, maxLabelWidth) + width.separator;
}

export function isHiddenBreadcrumbLevel(
  index: number,
  layout: BreadcrumbLayout,
) {
  return layout.rootHidden
    ? index < layout.hiddenCount
    : index > 0 && index <= layout.hiddenCount;
}

export function measureBreadcrumbLayout(
  ancestors: readonly AncestorWidth[],
  titleWidth: number,
  available: number,
  headerWidth: number,
  sibling?: BreadcrumbSnapshot,
): BreadcrumbLayout {
  // File actions can take different space at the same panel width. Keep the
  // shared levels in place when their existing layout still leaves a legible title.
  if (sibling?.headerWidth === headerWidth) {
    const layout = sibling.layout;
    const leadingWidth = ancestors.reduce(
      (total, width, index) => {
        if (isHiddenBreadcrumbLevel(index, layout)) return total;
        return total + getAncestorWidth(width, layout.overflowing);
      },
      layout.hiddenCount > 0 ? OVERFLOW_BUTTON_WIDTH : 0,
    );
    if (
      leadingWidth + Math.min(titleWidth, MIN_SIBLING_TITLE_WIDTH) <=
      available
    )
      return layout;
  }

  const overflowing =
    ancestors.reduce(
      (sum, width) => sum + getAncestorWidth(width, false),
      titleWidth,
    ) > available;
  const displayed = ancestors.map((width) =>
    getAncestorWidth(width, overflowing),
  );
  let used = displayed.reduce((sum, width) => sum + width, titleWidth);
  let hiddenCount = 0;
  // Collapse starting just after the root. Leave the root until last.
  while (used > available && hiddenCount < displayed.length - 1) {
    used -= displayed[hiddenCount + 1] ?? 0;
    if (hiddenCount === 0) used += OVERFLOW_BUTTON_WIDTH;
    hiddenCount += 1;
  }
  const rootHidden =
    used > available &&
    displayed.length > 0 &&
    OVERFLOW_BUTTON_WIDTH + titleWidth < used;
  return {
    hiddenCount: rootHidden ? displayed.length : hiddenCount,
    rootHidden,
    overflowing,
  };
}
