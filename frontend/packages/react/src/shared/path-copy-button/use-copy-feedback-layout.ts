import { useEffect, useState } from 'react';

export function useCopyFeedbackLayout() {
  const [content, setContent] = useState<HTMLSpanElement | null>(null);
  // Effect necessity: text width is known only after the browser lays it out.
  // Observe the label to animate width changes and disconnect when the popup closes.
  useEffect(() => {
    const text = content?.firstElementChild;
    if (!content || !text) {
      return;
    }
    const measureText = new ResizeObserver(([entry]) => {
      if (entry) {
        content.style.inlineSize = `${entry.contentRect.width}px`;
      }
    });
    measureText.observe(text);
    return () => {
      measureText.disconnect();
      content.style.removeProperty('inline-size');
    };
  }, [content]);
  return setContent;
}
