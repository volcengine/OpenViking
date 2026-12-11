/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useRef, useState } from "react";

import type { QuoteReferenceItem } from "../interface";

/**
 * CSS Custom Highlight API 的运行时 registry 是个 Map<string, Highlight>，
 * 但当前 TS lib 的 HighlightRegistry 只声明了 forEach，故在此补一个可用视图。
 */
type HighlightRegistry = {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
};

type HighlightWindow = Window & {
  CSS: typeof CSS & { highlights?: HighlightRegistry };
  Highlight?: new (...ranges: Range[]) => unknown;
};

let highlightInstance = 0;

const toContainerRect = (rect: DOMRect, box: DOMRect): DOMRectLike => ({
  top: rect.top - box.top,
  left: rect.left - box.left,
  width: rect.width,
  height: rect.height,
});

/** 字符区间 [start, end)，相对于容器内「可见文本」的偏移量 */
type OffsetRange = { start: number; end: number };

/** 一条注释在页面上的几何信息（相对容器，随布局动态重算） */
type AnnotationRect = {
  /** 数据索引 */
  index: number;
  /** 片段末尾锚点（末行右上角，相对容器），用于放置气泡 */
  anchor: { top: number; left: number; height: number };
};

/** 轻量矩形（相对容器坐标） */
type DOMRectLike = {
  top: number;
  left: number;
  width: number;
  height: number;
};

type UseTextAnnotationOptions = {
  /** 承载文本的已渲染 DOM 容器（可为任意结构：p、div、markdown 输出等） */
  containerRef: React.RefObject<HTMLElement | null>;
  /** 受控注释列表（结构复用 QuoteReferenceItem，用 extra.start/end 记偏移） */
  items: QuoteReferenceItem[];
  /** 当前需要高亮的字符区间 */
  highlightRange?: OffsetRange;
  /** 强制使用 overlay 矩形高亮，用于输入框聚焦后仍需稳定展示选区的场景 */
  forceOverlayHighlight?: boolean;
};

/** 命中的选区信息 */
type CapturedSelection = OffsetRange & {
  text: string;
  /** 选区末行锚点（相对容器），用于把工具条/气泡定位到片段末尾上方 */
  anchor: { top: number; left: number; height: number };
};

/**
 * 遍历容器内所有文本节点，累计出 [node, 该节点起始字符偏移] 的映射表。
 * 这是「字符偏移 ↔ DOM Range」双向换算的基础：不要求调用方切 span，
 * 因此可作用于任意已渲染的富文本（p / code / list / markdown 输出等）。
 *
 * 过滤：跳过带 data-annotation-ui 的子树（气泡编号、工具条 / 评论卡片文案），
 * 否则这些 UI 文本会污染字符偏移，导致选区映射与高亮错位。
 */
function collectTextNodes(root: HTMLElement): { node: Text; start: number }[] {
  const NodeFilterConstructor = root.ownerDocument.defaultView?.NodeFilter;
  const walker = root.ownerDocument.createTreeWalker(
    root,
    NodeFilterConstructor?.SHOW_TEXT ?? 4,
    {
      acceptNode(node) {
        const parent = (node as Text).parentElement;
        if (parent?.closest("[data-annotation-ui]")) {
          return NodeFilterConstructor?.FILTER_REJECT ?? 2;
        }
        return NodeFilterConstructor?.FILTER_ACCEPT ?? 1;
      },
    },
  );
  const result: { node: Text; start: number }[] = [];
  let offset = 0;
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    result.push({ node: textNode, start: offset });
    offset += textNode.data.length;
    current = walker.nextNode();
  }
  return result;
}

/** 把容器内某个 (node, offset) 端点换算为整体字符偏移 */
function pointToOffset(
  root: HTMLElement,
  nodes: { node: Text; start: number }[],
  node: Node,
  offset: number,
): number | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const hit = nodes.find((n) => n.node === node);
    return hit ? hit.start + offset : null;
  }
  if (!root.contains(node)) {
    return null;
  }
  try {
    const boundary = root.ownerDocument.createRange();
    boundary.selectNodeContents(root);
    boundary.setEnd(node, offset);
    return boundary.toString().length;
  } catch {
    return null;
  }
}

/** 由整体字符偏移构造 DOM Range（用于取几何/高亮） */
function offsetsToRange(
  nodes: { node: Text; start: number }[],
  start: number,
  end: number,
): Range | null {
  const locate = (offset: number) => {
    for (const n of nodes) {
      const nodeEnd = n.start + n.node.data.length;
      if (offset >= n.start && offset <= nodeEnd) {
        return { node: n.node, offset: offset - n.start };
      }
    }
    return null;
  };
  const from = locate(start);
  const to = locate(end);
  if (!from || !to) {
    return null;
  }
  const range = from.node.ownerDocument.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  return range;
}

/**
 * 通用文本注释 Hook。
 *
 * 职责（与 UI 完全解耦）：
 * - 把用户选区换算成字符偏移（captureSelection）；
 * - 依据 items 的 extra.start/end 动态计算气泡锚点；
 * - 用 CSS Custom Highlight API 做零侵入高亮（highlight(ranges)）；
 * - 通过 ResizeObserver + 滚动/字体加载监听在布局变化时重算，
 *   解决绝对定位方案「一次记录坐标、换行/resize 后错位」的问题。
 *
 * 调用方只需提供一个已渲染文本的 containerRef，不需要接管渲染或切 span，
 * 因此可无缝移植到任意文本片段。
 */
export function useTextAnnotation(options: UseTextAnnotationOptions) {
  const {
    containerRef,
    items,
    highlightRange,
    forceOverlayHighlight = false,
  } = options;
  const highlightStart = highlightRange?.start;
  const highlightEnd = highlightRange?.end;

  const highlightNameRef = useRef<string | null>(null);
  highlightNameRef.current ??= `ad-annotatable-text-${++highlightInstance}`;
  const [highlightRects, setHighlightRects] = useState<DOMRectLike[]>([]);
  // 每条注释的几何信息，随布局变化重算
  const [rects, setRects] = useState<AnnotationRect[]>([]);

  const rootWindow = containerRef.current?.ownerDocument
    .defaultView as HighlightWindow | null;
  const canUseHighlight = Boolean(
    rootWindow?.CSS?.highlights && rootWindow.Highlight,
  );
  const useCssHighlight = canUseHighlight && !forceOverlayHighlight;

  /** 捕获当前浏览器选区并换算为容器内字符偏移 + 末行锚点 */
  function captureSelection(): CapturedSelection | null {
    const container = containerRef.current;
    const selection = container?.ownerDocument.getSelection();
    if (
      !container ||
      !selection ||
      selection.isCollapsed ||
      selection.rangeCount === 0
    ) {
      return null;
    }
    const range = selection.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      return null;
    }
    const nodes = collectTextNodes(container);
    const rawStart = pointToOffset(
      container,
      nodes,
      range.startContainer,
      range.startOffset,
    );
    const rawEnd = pointToOffset(
      container,
      nodes,
      range.endContainer,
      range.endOffset,
    );
    if (rawStart == null || rawEnd == null) {
      return null;
    }
    const start = Math.min(rawStart, rawEnd);
    const end = Math.max(rawStart, rawEnd);
    if (end - start <= 0) {
      return null;
    }
    const box = container.getBoundingClientRect();
    const clientRects = Array.from(range.getClientRects());
    const bounding = toContainerRect(range.getBoundingClientRect(), box);
    // 末行矩形 → 片段末尾锚点（右上角）
    const lastRect = clientRects[clientRects.length - 1];
    const anchor = lastRect
      ? {
          top: lastRect.top - box.top,
          left: lastRect.right - box.left,
          height: lastRect.height,
        }
      : {
          top: bounding.top,
          left: bounding.left + bounding.width,
          height: bounding.height,
        };
    return {
      start,
      end,
      text: range.toString(),
      anchor,
    };
  }

  /** 依据 items 重算所有注释的几何（逐行矩形 + 末行锚点） */
  const recompute = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      setRects([]);
      setHighlightRects([]);
      return;
    }
    const nodes = collectTextNodes(container);
    const box = container.getBoundingClientRect();
    const next: AnnotationRect[] = [];
    items.forEach((item, index) => {
      const s = item.extra?.start;
      const e = item.extra?.end;
      if (typeof s !== "number" || typeof e !== "number") {
        return;
      }
      const range = offsetsToRange(nodes, s, e);
      if (!range) {
        return;
      }
      const clientRects = Array.from(range.getClientRects());
      const last = clientRects[clientRects.length - 1];
      const anchor = last
        ? {
            top: last.top - box.top,
            left: last.right - box.left,
            height: last.height,
          }
        : { top: 0, left: 0, height: 0 };
      next.push({ index, anchor });
    });
    setRects(next);

    setHighlightRects(
      typeof highlightStart === "number" && typeof highlightEnd === "number"
        ? (() => {
            const range = offsetsToRange(nodes, highlightStart, highlightEnd);
            return range
              ? Array.from(range.getClientRects()).map((rect) =>
                  toContainerRect(rect, box),
                )
              : [];
          })()
        : [],
    );
  }, [containerRef, highlightEnd, highlightStart, items]);

  // items 变化时重算几何
  useEffect(recompute, [recompute]);

  // 把最新的 recompute 存入 ref，供布局监听回调调用最新闭包（避免频繁重建 observer）
  const recomputeRef = useRef(recompute);
  recomputeRef.current = recompute;

  // 用 CSS Custom Highlight API 高亮当前字符区间。
  useEffect(() => {
    const container = containerRef.current;
    const document = container?.ownerDocument;
    const win = document?.defaultView as HighlightWindow | null;
    const highlights = win?.CSS?.highlights;
    const HighlightConstructor = win?.Highlight;
    const highlightName = highlightNameRef.current;
    if (!highlightName || !highlights) {
      return;
    }
    if (!useCssHighlight) {
      highlights.delete(highlightName);
      return;
    }
    if (
      !container ||
      !document ||
      !HighlightConstructor ||
      typeof highlightStart !== "number" ||
      typeof highlightEnd !== "number"
    ) {
      highlights.delete(highlightName);
      return;
    }
    const nodes = collectTextNodes(container);
    const range = offsetsToRange(nodes, highlightStart, highlightEnd);
    if (!range) {
      highlights.delete(highlightName);
      return;
    }
    const style = document.createElement("style");
    style.dataset.annotationUi = "true";
    style.textContent = `::highlight(${highlightName}) { background-color: rgba(var(--primary-6), 0.24); color: inherit; }`;
    document.head.append(style);
    highlights.set(highlightName, new HighlightConstructor(range));
    return () => {
      highlights.delete(highlightName);
      style.remove();
    };
  }, [containerRef, highlightEnd, highlightStart, useCssHighlight]);

  // 监听容器尺寸、内容、内部滚动、窗口 resize 和字体加载。
  // 通过 recomputeRef 调最新闭包，故本 effect 只需绑定一次，无需随 items 重建。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const run = () => recomputeRef.current();

    const win = container.ownerDocument.defaultView;
    const ResizeObserverConstructor = win?.ResizeObserver;
    const MutationObserverConstructor = win?.MutationObserver;
    let ro: ResizeObserver | undefined;
    if (ResizeObserverConstructor) {
      ro = new ResizeObserverConstructor(run);
      ro.observe(container);
    }
    const mutationObserver = MutationObserverConstructor
      ? new MutationObserverConstructor(run)
      : undefined;
    mutationObserver?.observe(container, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    container.addEventListener("scroll", run, true);
    win?.addEventListener("resize", run);
    // 字体异步加载完成后行高/换行会变，需重算
    (
      container.ownerDocument as {
        fonts?: { ready?: Promise<unknown> };
      }
    ).fonts?.ready?.then?.(run);

    return () => {
      ro?.disconnect();
      mutationObserver?.disconnect();
      container.removeEventListener("scroll", run, true);
      win?.removeEventListener("resize", run);
    };
  }, [containerRef]);

  function clearNativeSelection() {
    containerRef.current?.ownerDocument.getSelection()?.removeAllRanges();
  }

  return {
    /** 捕获当前选区 → 字符偏移 + 末行锚点 */
    captureSelection,
    /** 每条注释的末行锚点（已相对容器） */
    rects,
    /** 当前高亮区间对应的逐行矩形，供不支持 CSS Highlight API 时降级 */
    highlightRects,
    /** 是否走了 CSS Highlight API（否则需 overlay 矩形降级高亮） */
    canUseHighlight: useCssHighlight,
    /** 清除浏览器原生选区 */
    clearNativeSelection,
  };
}

export default useTextAnnotation;
