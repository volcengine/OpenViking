import { useEffect, type RefObject } from 'react';

export function useFileTreeTrailingFade(
  bodyRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  // 元素间的遮挡随实际滚动、尺寸和异步行内容变化，无法由 React 状态推导。
  // Observe the scrollport and row DOM because overlap depends on measured geometry.
  useEffect(() => {
    const body = bodyRef.current;
    const view = body?.ownerDocument.defaultView;
    if (!enabled || !body || !view) return;

    let frame = 0;
    const selector = '.ov-file-tree__row > .ov-file-tree__trailing';
    const overlapAttribute = 'data-overlapping-label';
    const trailingWidthProperty = '--ov-ui-file-tree-trailing-width';
    const toggleSelector = ':scope > .ov-file-tree__toggle';

    const update = () => {
      frame = 0;
      const slots = body.querySelectorAll<HTMLElement>(selector);
      // Batch layout reads before writing any attributes.
      const measurements = Array.from(slots, (slot) => {
        const row = slot.parentElement;
        const toggle = row?.querySelector<HTMLButtonElement>(toggleSelector);
        const label = row?.querySelector('.ov-file-tree__label');
        const trailing = slot.getBoundingClientRect();
        const name = label?.getBoundingClientRect();
        const overlaps =
          trailing.width > 0 &&
          name !== undefined &&
          name.left < trailing.right - 0.5 &&
          name.right > trailing.left + 0.5;
        return { slot, toggle, overlaps, width: `${trailing.width}px` };
      });
      for (const { slot, toggle, overlaps, width } of measurements) {
        slot.toggleAttribute(overlapAttribute, overlaps);
        if (
          toggle &&
          toggle.style.getPropertyValue(trailingWidthProperty) !== width
        ) {
          toggle.style.setProperty(trailingWidthProperty, width);
        }
      }
    };

    const schedule = () => {
      if (!frame) frame = view.requestAnimationFrame(update);
    };

    const resize = view.ResizeObserver && new view.ResizeObserver(schedule);
    const mutation = new view.MutationObserver(schedule);
    const fonts = body.ownerDocument.fonts;
    resize?.observe(body);
    mutation.observe(body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    body.addEventListener('scroll', schedule, { passive: true });
    fonts?.addEventListener('loadingdone', schedule);
    schedule();

    return () => {
      view.cancelAnimationFrame(frame);
      resize?.disconnect();
      mutation.disconnect();
      body.removeEventListener('scroll', schedule);
      fonts?.removeEventListener('loadingdone', schedule);
      body
        .querySelectorAll(`[${overlapAttribute}]`)
        .forEach((slot) => slot.removeAttribute(overlapAttribute));
      body
        .querySelectorAll<HTMLButtonElement>('.ov-file-tree__toggle')
        .forEach((toggle) =>
          toggle.style.removeProperty(trailingWidthProperty),
        );
    };
  }, [bodyRef, enabled]);
}
