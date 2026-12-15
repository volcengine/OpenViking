type Edges = Pick<DOMRectReadOnly, 'left' | 'right' | 'top' | 'bottom'>;

export function intersect(a: Edges, b: Edges): Edges {
  return {
    left: Math.max(a.left, b.left),
    right: Math.min(a.right, b.right),
    top: Math.max(a.top, b.top),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

export function hasArea(rect: Edges) {
  return rect.right > rect.left && rect.bottom > rect.top;
}

const clippingOverflow = /^(?:auto|scroll|hidden|clip|overlay)$/;

export function getClip(anchor: HTMLElement, viewport: Edges): Edges {
  const clip = { ...viewport };
  for (
    let parent = anchor.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    const { overflowX, overflowY } = window.getComputedStyle(parent);
    const clipX = clippingOverflow.test(overflowX);
    const clipY = clippingOverflow.test(overflowY);
    if (!clipX && !clipY) continue;
    const rect = parent.getBoundingClientRect();
    // Client dimensions exclude borders and scrollbars. Convert to viewport
    // coordinates so a scaled scroll container clips in the same space as its rows.
    if (clipX) {
      const scale = parent.offsetWidth ? rect.width / parent.offsetWidth : 1;
      const left = rect.left + parent.clientLeft * scale;
      clip.left = Math.max(clip.left, left);
      clip.right = Math.min(clip.right, left + parent.clientWidth * scale);
    }
    if (clipY) {
      const scale = parent.offsetHeight ? rect.height / parent.offsetHeight : 1;
      const top = rect.top + parent.clientTop * scale;
      clip.top = Math.max(clip.top, top);
      clip.bottom = Math.min(clip.bottom, top + parent.clientHeight * scale);
    }
  }
  return clip;
}
