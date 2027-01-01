/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import { type FC, useCallback, useEffect, useRef, useState } from "react";

import type {
  ContentRendererProps,
  FileViewerSelection,
  PageFitStrategy,
  PreparedPowerPoint,
  ViewerHandle,
  ViewerPageState,
  ViewerZoomState,
} from "../../core/types";
import {
  getAnnotationBorderColor,
  getAnnotationFillColor,
  getRangeRects,
  resolveAnnotationTheme,
} from "../../shared";
import { PageMinimap } from "../../shared/PageMinimap";
import type { PowerPointAnchor } from "./index";
import type { PowerPointTextSelectionPayload } from "./types";

interface Props extends ContentRendererProps<PreparedPowerPoint> {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  documentBackdrop?: boolean;
  initialFit?: PageFitStrategy;
  pageFlow?: "slide" | "continuous";
  showMinimap?: boolean;
}

/** 渲染库公开搜索结果的最小子集，对齐 `TextSearchResult`。 */
interface PptxSearchResult {
  slideIndex: number;
  nodeId: string;
  nodePath: string;
  textKind: "shape" | "table-cell";
  text: string;
  bounds: { x: number; y: number; w: number; h: number };
  rowIndex?: number;
  cellIndex?: number;
}

/** 从 `presentationData` 反查形状名与原始分片路径所需的最小结构。 */
interface PptxNodeLite {
  id: string;
  name?: string;
}
interface PptxSlideLite {
  slidePath?: string;
  nodes?: PptxNodeLite[];
}
interface PptxPresentationLite {
  slides?: PptxSlideLite[];
}

interface PptxViewerInstance {
  clearSearchHighlights?: () => void;
  currentSlideIndex: number;
  destroy: () => void;
  goToSlide: (index: number) => Promise<void>;
  highlightSearchResult?: (
    result: unknown,
    options?: Record<string, unknown>,
  ) => Promise<{ dispose: () => void } | null>;
  off: (type: string, listener: (event: unknown) => void) => unknown;
  on: (type: string, listener: (event: unknown) => void) => unknown;
  presentationData?: PptxPresentationLite | null;
  searchText?: (
    query: string | RegExp,
    options?: Record<string, unknown>,
  ) => PptxSearchResult[];
  setFitMode: (mode: "contain" | "none") => Promise<void>;
  setZoom: (percent: number) => Promise<void>;
  slideCount: number;
  slideHeight: number;
  slideWidth: number;
  zoomPercent: number;
  renderThumbnailToContainer: (
    index: number,
    container: HTMLElement,
    options?: { width?: number },
  ) => { dispose: () => void; ready: Promise<void> } | null;
}

const ZOOM_MIN_PCT = 10;
const ZOOM_MAX_PCT = 400;
const ZOOM_STEP_PCT = 10;

const PowerPointThumbnail: FC<{
  index: number;
  viewer: PptxViewerInstance;
}> = ({ index, viewer }) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    let handle: ReturnType<PptxViewerInstance["renderThumbnailToContainer"]>;
    let renderedWidth = 0;
    const render = () => {
      const width = Math.round(container.clientWidth || 125);
      if (width === renderedWidth) return;
      renderedWidth = width;
      handle?.dispose();
      container.replaceChildren();
      handle = viewer.renderThumbnailToContainer(index, container, { width });
      void handle?.ready.catch(() => undefined);
    };
    render();
    const observer = new ResizeObserver(render);
    observer.observe(container);
    return () => {
      observer.disconnect();
      handle?.dispose();
    };
  }, [index, viewer]);
  return <div ref={ref} />;
};

const getContentBoxSize = (element: HTMLElement, preciseHeight = false) => {
  const style = getComputedStyle(element);
  const horizontalPadding =
    Number.parseFloat(style.paddingLeft) +
    Number.parseFloat(style.paddingRight);
  const verticalPadding =
    Number.parseFloat(style.paddingTop) +
    Number.parseFloat(style.paddingBottom);
  const styledHeight = Number.parseFloat(style.height);

  return {
    height:
      preciseHeight && Number.isFinite(styledHeight)
        ? Math.min(element.clientHeight, styledHeight) - verticalPadding
        : Math.floor(element.clientHeight - verticalPadding),
    width: Math.floor(element.clientWidth - horizontalPadding),
  };
};

export const calculatePowerPointFitPercent = ({
  availableHeight,
  availableWidth,
  percentPrecision = 1,
  documentBackdrop = true,
  slideHeight,
  slideWidth,
  strategy,
}: {
  availableHeight: number;
  availableWidth: number;
  percentPrecision?: number;
  documentBackdrop?: boolean;
  slideHeight: number;
  slideWidth: number;
  strategy: PageFitStrategy;
}) => {
  const scale =
    strategy === "fit-width"
      ? availableWidth / slideWidth
      : Math.min(availableWidth / slideWidth, availableHeight / slideHeight);
  return Math.max(
    ZOOM_MIN_PCT,
    Math.min(
      ZOOM_MAX_PCT,
      documentBackdrop
        ? Math.floor(scale * 100 * percentPrecision) / percentPrecision
        : scale * 100,
    ),
  );
};

/** 从节点向上查找带有幻灯片归属标记的元素，返回其零基索引。 */
const resolveSlideIndex = (node: Node | null): number | null => {
  let element =
    node?.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : (node?.parentElement ?? null);
  while (element) {
    const raw = (element as HTMLElement).dataset?.fileViewerSlideIndex;
    if (raw !== undefined) {
      const value = Number.parseInt(raw, 10);
      if (Number.isFinite(value)) return value;
    }
    element = element.parentElement;
  }
  return null;
};

/** 归一化选中文本，剔除渲染换行导致的多余空白。 */
const normalizeSelectionText = (text: string) =>
  text.replace(/\s+/g, " ").trim();

/** 几何消歧：把选区视口矩形换算成幻灯片内在坐标中心点。 */
const rangeCenterInSlide = (
  range: Range,
  slideElement: HTMLElement,
  slideWidth: number,
  slideHeight: number,
): { x: number; y: number } | null => {
  const rects = getRangeRects(range);
  if (rects.length === 0) return null;
  const slideRect = slideElement.getBoundingClientRect();
  if (slideRect.width < 1 || slideRect.height < 1) return null;
  const scaleX = slideWidth / slideRect.width;
  const scaleY = slideHeight / slideRect.height;
  let sumX = 0;
  let sumY = 0;
  for (const rect of rects) {
    sumX += (rect.left + rect.right) / 2 - slideRect.left;
    sumY += (rect.top + rect.bottom) / 2 - slideRect.top;
  }
  return {
    x: (sumX / rects.length) * scaleX,
    y: (sumY / rects.length) * scaleY,
  };
};

/** 点到候选边界的距离平方；命中内部记 0。 */
const boundsDistanceSq = (
  point: { x: number; y: number },
  bounds: { x: number; y: number; w: number; h: number },
) => {
  const dx =
    point.x < bounds.x
      ? bounds.x - point.x
      : point.x > bounds.x + bounds.w
        ? point.x - (bounds.x + bounds.w)
        : 0;
  const dy =
    point.y < bounds.y
      ? bounds.y - point.y
      : point.y > bounds.y + bounds.h
        ? point.y - (bounds.y + bounds.h)
        : 0;
  return dx * dx + dy * dy;
};

/** 依据结构与几何信息构建 PPT 选区 payload；无法定位形状时仅给文本+页码。 */
export const buildPowerPointSelectionPayload = ({
  slideIndex,
  text,
  candidates,
  center,
  presentation,
}: {
  slideIndex: number;
  text: string;
  candidates: readonly PptxSearchResult[];
  center: { x: number; y: number } | null;
  presentation: PptxPresentationLite | null | undefined;
}): PowerPointTextSelectionPayload => {
  const payload: PowerPointTextSelectionPayload = {
    type: "text",
    text,
    slideNumber: slideIndex + 1,
  };

  const slideCandidates = candidates.filter(
    (item) => item.slideIndex === slideIndex,
  );
  if (slideCandidates.length === 0) return payload;

  let chosen = slideCandidates[0]!;
  if (slideCandidates.length > 1 && center) {
    let best = Number.POSITIVE_INFINITY;
    for (const candidate of slideCandidates) {
      const distance = boundsDistanceSq(center, candidate.bounds);
      if (distance < best) {
        best = distance;
        chosen = candidate;
      }
    }
  }

  payload.shape = { text: chosen.text, kind: chosen.textKind };
  payload.bounds = {
    x: chosen.bounds.x,
    y: chosen.bounds.y,
    w: chosen.bounds.w,
    h: chosen.bounds.h,
  };

  const slide = presentation?.slides?.[slideIndex];
  const node = slide?.nodes?.find((item) => item.id === chosen.nodeId);
  payload.source = {
    part: slide?.slidePath ?? `ppt/slides/slide${slideIndex + 1}.xml`,
    shapeId: chosen.nodeId,
    ...(node?.name ? { shapeName: node.name } : {}),
    ...(chosen.textKind === "table-cell"
      ? { row: chosen.rowIndex, col: chosen.cellIndex }
      : {}),
  };

  return payload;
};

export const PowerPointViewer: FC<Props> = ({
  documentBackdrop = true,
  annotations = [],
  emitSelection,
  fileName,
  onLoadingChange,
  initialFit = "fit-page",
  locale,
  onViewerStateChange,
  prepared,
  pageFlow = "slide",
  registerHandle,
  reportError,
  showMinimap = false,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<PptxViewerInstance | null>(null);
  const pageStateRef = useRef<ViewerPageState>({ current: 1, total: 0 });
  const [minimapState, setMinimapState] = useState<ViewerPageState>({
    current: 1,
    total: 0,
  });
  // slideIndex → 已渲染的 slide 根元素，用于把原生选区落到具体幻灯片。
  const slideElementsRef = useRef<Map<number, HTMLElement>>(new Map());
  const emitSelectionRef = useRef(emitSelection);
  emitSelectionRef.current = emitSelection;

  // 0 = auto-fit; positive value = user override in percent.
  // State drives re-renders; ref drives stable callbacks.
  const [userZoom, setUserZoom] = useState(0);
  const userZoomRef = useRef(0);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [rendered, setRendered] = useState(false);
  useRendererLoading(onLoadingChange, !rendered);
  const [viewerVersion, setViewerVersion] = useState(0);

  const currentZoom = userZoom > 0 ? userZoom / 100 : zoomPercent / 100;

  const setUserZoomMode = useCallback((pct: number) => {
    userZoomRef.current = pct;
    setUserZoom(pct);
  }, []);

  // Calculate FitPage scale — pure function, no dependency on state
  const computeFitPercent = useCallback(() => {
    const viewer = viewerRef.current;
    const container = containerRef.current;
    if (!viewer || !container) return 0;

    const slideW = viewer.slideWidth;
    const slideH = viewer.slideHeight;
    if (slideW < 10 || slideH < 10) return 0;

    const preciseFitPage =
      showMinimap && pageFlow === "continuous" && initialFit === "fit-page";
    const { height: availH, width: availW } = getContentBoxSize(
      container,
      preciseFitPage,
    );
    if (availW < 10 || availH < 10) return 0;

    return calculatePowerPointFitPercent({
      availableHeight: availH,
      availableWidth: availW,
      percentPrecision: preciseFitPage ? 10 : 1,
      documentBackdrop,
      slideHeight: slideH,
      slideWidth: slideW,
      strategy: initialFit,
    });
  }, [initialFit, pageFlow, showMinimap, documentBackdrop]);

  // Apply a zoom percentage to the viewer imperatively (no state loop)
  const applyZoom = useCallback((pct: number) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    setZoomPercent(pct);
    void viewer.setZoom(pct);
  }, []);

  // Recalculate fit — only when user hasn't manually zoomed
  const recalcFit = useCallback(() => {
    if (userZoomRef.current !== 0) return;
    const pct = computeFitPercent();
    if (pct < ZOOM_MIN_PCT) return;
    // Skip if viewer is already at this zoom — prevents render → sliderendered → recalc loop
    const viewer = viewerRef.current;
    if (
      viewer &&
      Math.abs(viewer.zoomPercent - pct) < (documentBackdrop ? 0.05 : 1e-6)
    )
      return;
    applyZoom(pct);
  }, [computeFitPercent, applyZoom, documentBackdrop]);

  // Initialize viewer — runs once per prepared source
  useEffect(() => {
    if (!prepared || !containerRef.current) return;

    const container = containerRef.current;
    const { PptxViewer, buffer } = prepared;
    setRendered(false);
    setMinimapState({ current: 1, total: 0 });

    let destroyed = false;
    let viewer: PptxViewerInstance | null = null;
    let fitSafetyTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleInitialFit = () => {
      // Double rAF ensures layout/paint is settled; the idempotency guard
      // inside recalcFit makes this safe to call multiple times.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!destroyed) recalcFit();
        });
      });
    };

    const instance = new PptxViewer(container, {
      fitMode: "none",
      lazyMedia: true,
      lazySlides: pageFlow === "continuous",
      pdfjs: false,
      zoomPercent: 100,
    }) as unknown as PptxViewerInstance;

    viewer = instance;
    viewerRef.current = viewer;
    setViewerVersion((value) => value + 1);

    const onSlideChange = (event: unknown) => {
      const customEvent = event as CustomEvent<{ index: number }>;
      if (!viewer) return;
      const idx = (customEvent.detail?.index ?? viewer.currentSlideIndex) + 1;
      pageStateRef.current = {
        current: idx,
        total: viewer.slideCount,
      };
      setMinimapState(pageStateRef.current);
      onViewerStateChange({ page: pageStateRef.current });
    };

    const slideElements = slideElementsRef.current;
    const onSlideRendered = (event: unknown) => {
      if (destroyed || !viewer) return;
      const detail = (
        event as CustomEvent<{ index: number; element: HTMLElement }>
      ).detail;
      if (detail?.element && typeof detail.index === "number") {
        // 标记归属，供原生选区映射回幻灯片；比猜测第三方 DOM 更稳定。
        detail.element.dataset.fileViewerSlideIndex = String(detail.index);
        slideElements.set(detail.index, detail.element);
      }
      setRendered(true);
      // First real slide render is the most reliable point to calculate fit —
      // the slide DOM exists and container dimensions are final.
      scheduleInitialFit();
    };
    const onSlideUnmounted = (event: unknown) => {
      const detail = (event as CustomEvent<{ index: number }>).detail;
      if (typeof detail?.index === "number") slideElements.delete(detail.index);
    };

    viewer.on("slidechange", onSlideChange);
    viewer.on("sliderendered", onSlideRendered);
    viewer.on("slideunmounted", onSlideUnmounted);

    const openMethod = instance as unknown as {
      open: (
        input: ArrayBuffer,
        opts?: Record<string, unknown>,
      ) => Promise<void>;
    };

    openMethod
      .open(buffer, {
        lazySlides: pageFlow === "continuous",
        listOptions:
          pageFlow === "continuous"
            ? { overscanViewport: 1.5, windowed: true }
            : undefined,
        renderMode: pageFlow === "continuous" ? "list" : "slide",
      })
      .then(() => {
        if (destroyed || !viewer) return;
        const total = viewer.slideCount;
        pageStateRef.current = {
          current: viewer.currentSlideIndex + 1,
          total,
        };
        setMinimapState(pageStateRef.current);
        onViewerStateChange({ page: pageStateRef.current });
        scheduleInitialFit();
        // Safety net for slow layout / iframe sizing
        fitSafetyTimer = setTimeout(() => {
          if (!destroyed) recalcFit();
        }, 300);
      })
      .catch((error: unknown) => {
        if (!destroyed) reportError(error);
      });

    // Refit on element or window changes. Some iframe hosts resize the
    // viewport without reliably delivering an element ResizeObserver entry.
    let resizeRaf: ReturnType<typeof requestAnimationFrame> | null = null;
    const scheduleResizeFit = () => {
      if (destroyed) return;
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        if (!destroyed) recalcFit();
      });
    };
    const ro = new ResizeObserver(scheduleResizeFit);
    ro.observe(container);
    window.addEventListener("resize", scheduleResizeFit);

    return () => {
      destroyed = true;
      if (fitSafetyTimer !== null) clearTimeout(fitSafetyTimer);
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      window.removeEventListener("resize", scheduleResizeFit);
      if (viewer) {
        viewer.off("slidechange", onSlideChange);
        viewer.off("sliderendered", onSlideRendered);
        viewer.off("slideunmounted", onSlideUnmounted);
        try {
          viewer.destroy();
        } catch {
          // ignore
        }
      }
      slideElements.clear();
      emitSelectionRef.current?.(null);
      viewerRef.current = null;
    };
  }, [prepared, onViewerStateChange, pageFlow, reportError, recalcFit]);

  useEffect(() => {
    void viewerVersion;
    const viewer = viewerRef.current;
    if (!viewer || !rendered || !viewer.highlightSearchResult) return;
    let active = true;
    const handles: Array<{ dispose: () => void }> = [];
    const draw = async () => {
      const annotationTheme = resolveAnnotationTheme(containerRef.current);
      handles.splice(0).forEach((handle) => handle.dispose());
      viewer.clearSearchHighlights?.();
      for (const annotation of annotations) {
        const anchor = annotation.anchor as Partial<PowerPointAnchor>;
        if (
          typeof anchor.slideIndex !== "number" ||
          typeof anchor.nodeId !== "string" ||
          typeof anchor.nodePath !== "string"
        ) {
          continue;
        }
        const handle = await viewer.highlightSearchResult?.(anchor, {
          backgroundColor: getAnnotationFillColor(
            annotation.color,
            annotationTheme,
          ),
          borderColor: getAnnotationBorderColor(
            annotation.color,
            annotationTheme,
          ),
          className: `${prefixCls}-pptx__annotation`,
          scrollIntoView: false,
          zIndex: 2,
        });
        if (active && handle) handles.push(handle);
        else handle?.dispose();
      }
    };
    const handleRendered = () => {
      void draw();
    };
    viewer.on("sliderendered", handleRendered);
    void draw();
    return () => {
      active = false;
      viewer.off("sliderendered", handleRendered);
      handles.splice(0).forEach((handle) => handle.dispose());
      viewer.clearSearchHighlights?.();
    };
  }, [annotations, prefixCls, rendered, viewerVersion]);

  // Native selection → semantic payload. DOM anchors never leave this layer;
  // we translate the browser Range into slide-space structure via searchText.
  useEffect(() => {
    if (!prepared || !rendered) return;
    const container = containerRef.current;
    const emit = emitSelectionRef.current;
    if (!container || !emit) return;

    const doc = container.ownerDocument;
    let frame: number | null = null;

    const clearNativeSelection = () => {
      doc.getSelection()?.removeAllRanges();
    };

    const process = () => {
      frame = null;
      const viewer = viewerRef.current;
      if (!viewer) return;
      const selection = doc.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        emit(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        emit(null);
        return;
      }
      const startSlide = resolveSlideIndex(range.startContainer);
      const endSlide = resolveSlideIndex(range.endContainer);
      if (startSlide === null) {
        emit(null);
        return;
      }
      if (endSlide !== null && endSlide !== startSlide) {
        // 跨幻灯片选区无法映射到单一结构，丢弃并清除原生选区。
        clearNativeSelection();
        emit(null);
        return;
      }

      const rawText = selection.toString();
      const text = normalizeSelectionText(rawText);
      if (!text) {
        emit(null);
        return;
      }

      const slideElement = slideElementsRef.current.get(startSlide) ?? null;
      const center =
        slideElement && viewer.slideWidth > 0 && viewer.slideHeight > 0
          ? rangeCenterInSlide(
              range,
              slideElement,
              viewer.slideWidth,
              viewer.slideHeight,
            )
          : null;

      let candidates: PptxSearchResult[] = [];
      try {
        candidates = viewer.searchText?.(text, { snippetRadius: 0 }) ?? [];
      } catch {
        candidates = [];
      }

      const rects = getRangeRects(range);
      emit({
        anchor: rects.length > 0 ? { rects } : undefined,
        fileType: "powerpoint",
        payload: buildPowerPointSelectionPayload({
          slideIndex: startSlide,
          text,
          candidates,
          center,
          presentation: viewer.presentationData ?? null,
        }),
        viewMode: "preview",
      });
    };

    const handleSelectionChange = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(process);
    };

    doc.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      doc.removeEventListener("selectionchange", handleSelectionChange);
      emitSelectionRef.current?.(null);
    };
  }, [prepared, rendered]);

  // Register toolbar handle — rebuilt when zoom state changes
  useEffect(() => {
    if (!prepared || !rendered) {
      registerHandle(null);
      return;
    }

    const zoomState: ViewerZoomState = {
      fit:
        userZoomRef.current === 0
          ? initialFit === "fit-width"
            ? "width"
            : "container"
          : "none",
      max: ZOOM_MAX_PCT / 100,
      min: ZOOM_MIN_PCT / 100,
      value: currentZoom,
    };
    onViewerStateChange({ zoom: zoomState });

    const handle: ViewerHandle = {
      page: {
        getState: () => pageStateRef.current,
        goTo: (page: number) => {
          const viewer = viewerRef.current;
          if (!viewer) return;
          const target = Math.min(
            Math.max(1, page),
            pageStateRef.current.total,
          );
          void viewer.goToSlide(target - 1);
        },
        next: () => {
          const viewer = viewerRef.current;
          if (
            viewer &&
            viewer.currentSlideIndex < pageStateRef.current.total - 1
          ) {
            void viewer.goToSlide(viewer.currentSlideIndex + 1);
          }
        },
        prev: () => {
          const viewer = viewerRef.current;
          if (viewer && viewer.currentSlideIndex > 0) {
            void viewer.goToSlide(viewer.currentSlideIndex - 1);
          }
        },
      },
      zoom: {
        fitContainer: () => {
          setUserZoomMode(0);
          recalcFit();
        },
        fitWidth: () => {
          const viewer = viewerRef.current;
          const container = containerRef.current;
          if (!viewer || !container) return;
          const slideW = viewer.slideWidth;
          if (slideW < 10) return;
          const { width: availableWidth } = getContentBoxSize(container);
          if (availableWidth < 10) return;
          const pct = calculatePowerPointFitPercent({
            availableHeight: container.clientHeight,
            availableWidth,
            documentBackdrop,
            slideHeight: viewer.slideHeight,
            slideWidth: slideW,
            strategy: "fit-width",
          });
          setUserZoomMode(pct);
          applyZoom(pct);
        },
        getState: () => zoomState,
        reset: () => {
          setUserZoomMode(0);
          recalcFit();
        },
        zoomIn: () => {
          const viewer = viewerRef.current;
          if (!viewer) return;
          const base =
            userZoomRef.current > 0
              ? userZoomRef.current
              : viewer.zoomPercent || 100;
          const next = Math.min(ZOOM_MAX_PCT, base + ZOOM_STEP_PCT);
          setUserZoomMode(next);
          applyZoom(next);
        },
        zoomOut: () => {
          const viewer = viewerRef.current;
          if (!viewer) return;
          const base =
            userZoomRef.current > 0
              ? userZoomRef.current
              : viewer.zoomPercent || 100;
          const next = Math.max(ZOOM_MIN_PCT, base - ZOOM_STEP_PCT);
          setUserZoomMode(next);
          applyZoom(next);
        },
        zoomTo: (scale: number) => {
          if (!Number.isFinite(scale)) return;
          const percent = Math.max(
            ZOOM_MIN_PCT,
            Math.min(ZOOM_MAX_PCT, Math.round(scale * 10000) / 100),
          );
          setUserZoomMode(percent);
          applyZoom(percent);
        },
      },
    };

    registerHandle(handle);
    return () => registerHandle(null);
  }, [
    prepared,
    initialFit,
    documentBackdrop,
    rendered,
    currentZoom,
    recalcFit,
    applyZoom,
    setUserZoomMode,
    onViewerStateChange,
    registerHandle,
  ]);

  if (!prepared) return null;

  const minimapEnabled = showMinimap && pageFlow === "continuous";
  const viewer = viewerRef.current;
  const viewport = (
    <div ref={containerRef} className={`${prefixCls}-pptx__viewport`} />
  );

  return (
    <div
      className={`${prefixCls}-pptx`}
      data-initial-fit={initialFit}
      data-page-flow={pageFlow}
      data-file-viewer-pptx
      data-document-backdrop={documentBackdrop}
      role="region"
      aria-label={fileName}
    >
      {minimapEnabled ? (
        <div className={`${prefixCls}-pptx__content`}>
          {viewer && minimapState.total > 0 && (
            <PageMinimap
              current={minimapState.current}
              items={Array.from({ length: minimapState.total }, (_, index) => ({
                aspectRatio: viewer.slideWidth / viewer.slideHeight,
                key: index,
              }))}
              locale={locale}
              onSelect={(index) => {
                void viewer.goToSlide(index);
              }}
              renderPreview={(index) => (
                <PowerPointThumbnail index={index} viewer={viewer} />
              )}
              unit="slide"
            />
          )}
          {viewport}
        </div>
      ) : (
        viewport
      )}
      <div className={`${prefixCls}-pptx__notice`}>
        低保真预览，动画、字体、母版与复杂元素可能与原文件不一致
      </div>
    </div>
  );
};

export const createPowerPointViewerComponent = (
  {
    documentBackdrop = true,
    initialFit,
    pageFlow,
    showMinimap,
  }: Pick<Props, "documentBackdrop"> &
    Required<Pick<Props, "initialFit" | "pageFlow" | "showMinimap">>,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps<PreparedPowerPoint>> => {
  const ConfiguredPowerPointViewer: FC<
    ContentRendererProps<PreparedPowerPoint>
  > = (props) => (
    <PowerPointViewer
      {...props}
      documentBackdrop={documentBackdrop}
      emitSelection={emitSelection}
      initialFit={initialFit}
      pageFlow={pageFlow}
      showMinimap={showMinimap}
    />
  );
  ConfiguredPowerPointViewer.displayName = "ConfiguredPowerPointViewer";
  return ConfiguredPowerPointViewer;
};

export default PowerPointViewer;
