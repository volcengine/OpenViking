import { useEffect, useState } from 'react';
import type { RefObject } from 'react';

export function useStackedNoticeHeights(
  listRef: RefObject<HTMLDivElement | null>,
  showHistory: boolean,
  noticeOrder: string,
): readonly number[] | null {
  const [heights, setHeights] = useState<readonly number[] | null>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    const measure = () =>
      Array.from(
        list.querySelectorAll<HTMLElement>(
          '.ov-workbench-task-notice-stack__layer',
        ),
      ).map((layer) => {
        const card = layer.querySelector<HTMLElement>('.ov-notification');
        if (!card) {
          return 0;
        }
        const footer = card.querySelector<HTMLElement>(
          '.ov-notification__footer',
        );
        if (!footer) {
          return card.offsetHeight;
        }
        const cardStyle = window.getComputedStyle(card);
        const footerStyle = window.getComputedStyle(footer);
        return Math.max(
          0,
          card.offsetHeight -
            footer.offsetHeight -
            (parseFloat(footerStyle.marginTop) || 0) -
            (parseFloat(cardStyle.rowGap) || 0) +
            16 -
            (parseFloat(cardStyle.paddingBottom) || 0),
        );
      });
    if (!showHistory) {
      setHeights(measure());
      return;
    }
    const refresh = () => {
      const next = measure();
      setHeights((current) =>
        current?.length === next.length &&
        current.every((height, index) => height === next[index])
          ? current
          : next,
      );
    };
    const timer = window.setTimeout(refresh, 0);
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(refresh);
    list
      .querySelectorAll('.ov-notification')
      .forEach((card) => observer?.observe(card));
    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
    };
  }, [listRef, showHistory, noticeOrder]);
  return heights;
}
