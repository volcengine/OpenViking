import { useLayoutEffect } from 'react';

const SHIFT = '--ov-ui-scope-switcher-panel-shift';

export function usePanelPosition(panel: HTMLDivElement | null) {
  // Sync the committed panel with viewport edges before paint. Wrapping, async
  // content, scrolling and resizing can move its box without a user action.
  // Disconnect observers/listeners and remove the correction on close/unmount.
  useLayoutEffect(() => {
    if (!panel) return;
    const clippingParents = new Set<Element>();
    const update = () => {
      panel.style.removeProperty(SHIFT);
      panel.style.removeProperty('max-width');
      // The phone layout is already a fixed, inset bottom sheet.
      if (window.getComputedStyle(panel).position === 'fixed') return;
      let rect = panel.getBoundingClientRect();
      if (!rect.width) return;
      // A panel can be inside the viewport but clipped by a scrolling parent.
      let start = 0;
      let end = window.innerWidth;
      for (
        let node = panel.parentElement;
        node && node !== document.body;
        node = node.parentElement
      ) {
        const overflow = window.getComputedStyle(node).overflowX;
        if (!overflow || overflow === 'visible') continue;
        if (!clippingParents.has(node)) {
          clippingParents.add(node);
          observer.observe(node);
        }
        const bounds = node.getBoundingClientRect();
        if (!bounds.width) continue;
        const scale = bounds.width / (node.offsetWidth || bounds.width);
        const left = bounds.left + node.clientLeft * scale;
        start = Math.max(start, left);
        end = Math.min(
          end,
          node.clientWidth ? left + node.clientWidth * scale : bounds.right,
        );
      }
      const scale = rect.width / (panel.offsetWidth || rect.width);
      if (end <= start) return;
      if (rect.width > end - start) {
        panel.style.maxWidth = `${(end - start) / scale}px`;
        rect = panel.getBoundingClientRect();
      }
      const gap = Math.min(8, Math.max(0, (end - start - rect.width) / 2));
      const left = Math.max(
        start + gap,
        Math.min(rect.left, end - rect.width - gap),
      );
      panel.style.setProperty(SHIFT, `${(left - rect.left) / scale}px`);
    };
    const observer = new ResizeObserver(update);
    update();
    const switcher = panel.closest('.ov-scope-switcher');
    // A preceding level can resize and move this one while the row count and
    // both this level's and the switcher's dimensions remain unchanged.
    for (const node of [
      panel,
      panel.parentElement,
      switcher,
      ...(switcher?.querySelectorAll('.ov-scope-switcher__level') ?? []),
    ]) {
      if (node) observer.observe(node);
    }
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      observer.disconnect();
      panel.style.removeProperty('max-width');
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      panel.style.removeProperty(SHIFT);
    };
  }, [panel]);
}
