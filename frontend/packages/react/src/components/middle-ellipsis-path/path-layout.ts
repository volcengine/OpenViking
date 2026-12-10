const VIKING_URI_PREFIX = 'viking://';

export interface DisplayPathParts {
  text: string;
  protocol: string;
  segments: string[];
  hasTrailingSlash: boolean;
}

/**
 * Split a path into its protocol and levels so the display can drop whole
 * levels instead of characters. The trailing slash is kept because a directory
 * URI and the file URI below it must stay distinguishable.
 */
export function splitDisplayPath(value: string): DisplayPathParts {
  const text = value.trim();
  const hasProtocol = text.startsWith(VIKING_URI_PREFIX);
  const body = hasProtocol ? text.slice(VIKING_URI_PREFIX.length) : text;
  const hasTrailingSlash = body.length > 1 && body.endsWith('/');
  const segments = (hasTrailingSlash ? body.slice(0, -1) : body)
    .split('/')
    .filter(Boolean);

  return {
    text,
    protocol: hasProtocol ? VIKING_URI_PREFIX : '',
    segments,
    hasTrailingSlash,
  };
}

/**
 * Measure the available width owned by the surrounding row or parent container.
 * A collapsed path narrows itself, so measuring its own width would keep it
 * collapsed forever.
 */
export function measureAvailableWidth(container: HTMLElement): number {
  const row = container.closest<HTMLElement>('[data-reference-row]');
  if (!row) {
    const parent = container.parentElement;
    if (!parent) {
      return container.clientWidth;
    }
    const parentStyle = window.getComputedStyle(parent);
    const horizontalPadding =
      (Number.parseFloat(parentStyle.paddingLeft) || 0) +
      (Number.parseFloat(parentStyle.paddingRight) || 0);
    return Math.max(0, parent.clientWidth - horizontalPadding);
  }

  let occupied = 0;
  for (const sibling of Array.from(row.children)) {
    if (sibling.contains(container)) {
      continue;
    }
    occupied += sibling.getBoundingClientRect().width;
    occupied += Number.parseFloat(window.getComputedStyle(row).columnGap) || 0;
  }
  const tag = container.closest<HTMLElement>('.ov-viking-bot__reference-tag');
  if (tag) {
    const tagStyle = window.getComputedStyle(tag);
    occupied +=
      (Number.parseFloat(tagStyle.paddingLeft) || 0) +
      (Number.parseFloat(tagStyle.paddingRight) || 0);
    for (const sibling of Array.from(tag.children)) {
      if (sibling.contains(container)) {
        continue;
      }
      occupied += sibling.getBoundingClientRect().width;
      occupied += Number.parseFloat(tagStyle.columnGap) || 0;
    }
  }

  return Math.max(0, row.clientWidth - occupied);
}
