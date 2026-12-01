import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Reports whether a single-line element clips its text. A hint about the full text
 * only helps once the text is actually cut off.
 */
export function useTruncated<T extends HTMLElement>() {
  const [truncated, setTruncated] = useState(false);
  const node = useRef<T | null>(null);
  const measure = useCallback(() => {
    const element = node.current;
    if (element) setTruncated(element.scrollWidth > element.clientWidth);
  }, []);
  const ref = useCallback(
    (element: T | null) => {
      node.current = element;
      measure();
    },
    [measure],
  );
  // useEffect 必要性：用 ResizeObserver 订阅元素自身与内容的尺寸；文字换行、
  // 面板变宽变窄都会改变是否截断，而 DOM 尺寸只能在提交后读取，渲染时算不出来。
  // 元素更换或卸载时 disconnect，避免旧订阅继续回调。
  useEffect(() => {
    const element = node.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [measure]);
  return { ref, truncated };
}
