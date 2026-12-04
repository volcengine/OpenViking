import { useEffect, useState, type RefObject } from 'react';

export function useCopyFeedbackLayout(anchor: RefObject<HTMLElement | null>) {
  const [content, setContent] = useState<HTMLSpanElement | null>(null);
  // Effect necessity: the browser positions and clamps the portaled surface after
  // commit. Its box and the anchor's box cannot be derived while rendering.
  // Observe the rendered text to animate its width and keep the arrow on the
  // trigger as the surface resizes or clamps. Release observers on close.
  useEffect(() => {
    const surface = content?.parentElement;
    const text = content?.firstElementChild;
    const trigger = anchor.current;
    if (!content || !surface || !text || !trigger) return;
    const measureText = new ResizeObserver(([entry]) => {
      if (entry) content.style.inlineSize = `${entry.contentRect.width}px`;
    });
    measureText.observe(text);
    const update = () => {
      const button = trigger.getBoundingClientRect();
      const popup = surface.getBoundingClientRect();
      const position = button.left + button.width / 2 - popup.left;
      const offset = Math.min(Math.max(position, 12), popup.width - 12);
      const value = `${offset}px`;
      if (surface.style.getPropertyValue('--ov-ui-path-copy-arrow-x') !== value)
        surface.style.setProperty('--ov-ui-path-copy-arrow-x', value);
    };
    const observer = new MutationObserver(update);
    observer.observe(surface, { attributes: true, attributeFilter: ['style'] });
    const resize = new ResizeObserver(update);
    resize.observe(surface);
    resize.observe(trigger);
    const frame = window.requestAnimationFrame(update);
    return () => {
      observer.disconnect();
      measureText.disconnect();
      resize.disconnect();
      content.style.removeProperty('inline-size');
      window.cancelAnimationFrame(frame);
      surface.style.removeProperty('--ov-ui-path-copy-arrow-x');
    };
  }, [anchor, content]);
  return setContent;
}
