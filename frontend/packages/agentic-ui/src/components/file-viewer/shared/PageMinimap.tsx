/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../config-provider";
import {
  type FC,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export interface PageMinimapItem {
  aspectRatio: number;
  key: string | number;
}

interface Props {
  current: number;
  items: readonly PageMinimapItem[];
  locale: "en-US" | "zh-CN";
  onSelect: (index: number) => void;
  renderPreview: (index: number) => ReactNode;
  unit?: "page" | "slide";
}

const MinimapButton: FC<{
  active: boolean;
  aspectRatio: number;
  className: string;
  index: number;
  label: string;
  onSelect: () => void;
  renderPreview: () => ReactNode;
  visible: boolean;
}> = ({
  active,
  aspectRatio,
  className,
  index,
  label,
  onSelect,
  renderPreview,
  visible,
}) => {
  return (
    <button
      aria-current={active ? "page" : undefined}
      aria-label={label}
      className={`${className}__item`}
      data-page={index + 1}
      onClick={onSelect}
      style={{ aspectRatio: aspectRatio > 0 ? aspectRatio : 1 }}
      type="button"
    >
      <span aria-hidden="true" className={`${className}__preview`}>
        {visible && renderPreview()}
      </span>
    </button>
  );
};

export const PageMinimap: FC<Props> = ({
  current,
  items,
  locale,
  onSelect,
  renderPreview,
  unit = "page",
}) => {
  const agenticConfig = useConfig();
  const className = `${agenticConfig.getPrefixCls("file-viewer")}-minimap`;
  const railRef = useRef<HTMLElement>(null);
  const [rail, setRail] = useState<HTMLElement | null>(null);
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const isZh = locale === "zh-CN";
  const setRailRef = useCallback((node: HTMLElement | null) => {
    railRef.current = node;
    setRail(node);
  }, []);

  useEffect(() => {
    if (
      !rail ||
      items.length === 0 ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        setVisiblePages((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            const index =
              Number((entry.target as HTMLElement).dataset.page) - 1;
            if (entry.isIntersecting) next.add(index);
            else next.delete(index);
          }
          return next;
        });
      },
      { root: rail, rootMargin: "180px 0px" },
    );
    rail.querySelectorAll("button[data-page]").forEach((button) => {
      observer.observe(button);
    });
    return () => observer.disconnect();
  }, [rail, items.length]);

  useEffect(() => {
    const container = railRef.current;
    const selected = container?.querySelector<HTMLElement>(
      `[data-page="${current}"]`,
    );
    if (!container || !selected || container.clientHeight <= 0) return;
    if (current === 1) {
      container.scrollTop = 0;
      return;
    }
    const itemTop = selected.offsetTop;
    if (itemTop < container.scrollTop) container.scrollTop = itemTop;
    else if (
      itemTop + selected.offsetHeight >
      container.scrollTop + container.clientHeight
    ) {
      container.scrollTop =
        itemTop + selected.offsetHeight - container.clientHeight;
    }
  }, [current]);

  return (
    <aside
      aria-label={isZh ? "页面缩略图" : "Page thumbnails"}
      className={className}
      ref={setRailRef}
    >
      {items.map((item, index) => (
        <MinimapButton
          active={current === index + 1}
          aspectRatio={item.aspectRatio}
          className={className}
          index={index}
          key={item.key}
          label={
            isZh
              ? `第 ${index + 1} ${unit === "slide" ? "张" : "页"}`
              : `${unit === "slide" ? "Slide" : "Page"} ${index + 1}`
          }
          onSelect={() => onSelect(index)}
          renderPreview={() => renderPreview(index)}
          visible={
            current === index + 1 ||
            visiblePages.has(index) ||
            typeof IntersectionObserver === "undefined"
          }
        />
      ))}
    </aside>
  );
};
