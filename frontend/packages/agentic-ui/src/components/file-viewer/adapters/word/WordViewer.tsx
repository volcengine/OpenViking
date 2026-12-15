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
  DOMAnchor,
  FileViewerAnnotation,
  FileViewerSelection,
  PageFitStrategy,
  PreparedWord,
  ViewerHandle,
  ViewerZoomState,
} from "../../core/types";
import {
  getRangeRects,
  resolveDOMAnchor,
  useDOMAnnotations,
} from "../../shared";
import { PageMinimap } from "../../shared/PageMinimap";

import { DOCX_RUNTIME_LIMITS } from "./runtime-limits";
import type { WordTextSelectionPayload } from "./types";

interface Props extends ContentRendererProps<PreparedWord> {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  documentBackdrop?: boolean;
  initialFit?: PageFitStrategy;
  pageFlow?: "page" | "continuous";
  showMinimap?: boolean;
}
type Mode = "layout" | "reading";

const QUALITY_SOURCE_MIN = 50;
const QUALITY_VISIBLE_MIN = 30;
const QUALITY_COVERAGE_SOURCE_MIN = 200;
const QUALITY_COVERAGE_THRESHOLD = 0.25;
const COVERAGE_FRAGMENT_LEN = 24;

const ZOOM_MIN = 0.1;
const ZOOM_MAX = 3;
const ZOOM_STEP = 0.1;
const LAYOUT_READY_DELAY_MS = 120;

const WordThumbnail: FC<{ page: HTMLElement }> = ({ page }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = ref.current;
    if (!container) return;
    const width = page.offsetWidth || 816;
    const height = page.offsetHeight || 1056;
    const wrapper = document.createElement("div");
    wrapper.className = "docx-wrapper";
    wrapper.style.width = `${width}px`;
    wrapper.style.height = `${height}px`;
    wrapper.style.transformOrigin = "top left";
    const clone = page.cloneNode(true) as HTMLElement;
    clone.style.margin = "0";
    clone.style.boxShadow = "none";
    clone.removeAttribute("id");
    clone
      .querySelectorAll("[id]")
      .forEach((node) => node.removeAttribute("id"));
    wrapper.appendChild(clone);
    container.appendChild(wrapper);
    const resize = () => {
      wrapper.style.transform = `scale(${(container.clientWidth || 125) / width})`;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    return () => {
      observer.disconnect();
      wrapper.remove();
    };
  }, [page]);
  return <div className={`${prefixCls}-word__minimap-preview`} ref={ref} />;
};

export const computeQuality = (
  sourceText: string,
  visibleText: string,
  pageCount: number,
): { degraded: boolean; reason?: string } => {
  if (pageCount === 0) return { degraded: true, reason: "未生成页面" };

  const sourceLen = sourceText.length;
  const visibleLen = visibleText.length;

  if (sourceLen >= QUALITY_SOURCE_MIN && visibleLen < QUALITY_VISIBLE_MIN) {
    return { degraded: true, reason: "可见文本过少" };
  }

  if (sourceLen >= QUALITY_COVERAGE_SOURCE_MIN) {
    const maxSamples = 512;
    const maxStart = sourceLen - COVERAGE_FRAGMENT_LEN;
    const step = Math.max(1, Math.floor((maxStart + 1) / maxSamples));
    let sampled = 0;
    let matched = 0;
    for (let i = 0; i <= maxStart; i += step) {
      sampled++;
      if (
        visibleText.includes(sourceText.slice(i, i + COVERAGE_FRAGMENT_LEN))
      ) {
        matched++;
      }
    }
    const coverage = sampled > 0 ? matched / sampled : 1;
    if (coverage < QUALITY_COVERAGE_THRESHOLD) {
      return { degraded: true, reason: "内容覆盖明显不足" };
    }
  }

  return { degraded: false };
};

export const hasReadableContent = (html: string): boolean => {
  if (html.replace(/<[^>]*>/g, "").trim().length > 0) return true;
  return /<img\s/i.test(html) || /<table[\s>]/i.test(html);
};

export const calculateWordFitScale = ({
  availableHeight,
  availableWidth,
  documentBackdrop = true,
  pageHeight,
  pageWidth,
  precision = 100,
  strategy,
}: {
  availableHeight: number;
  availableWidth: number;
  documentBackdrop?: boolean;
  pageHeight: number;
  pageWidth: number;
  precision?: number;
  strategy: PageFitStrategy;
}) => {
  const widthScale = availableWidth / pageWidth;
  const scale =
    strategy === "fit-width"
      ? widthScale
      : Math.min(widthScale, availableHeight / pageHeight);
  return Math.max(
    ZOOM_MIN,
    Math.min(
      strategy === "fit-width" ? ZOOM_MAX : 1,
      documentBackdrop ? Math.floor(scale * precision) / precision : scale,
    ),
  );
};

const BLOCK_SELECTOR = "p,li,blockquote,pre,h1,h2,h3,h4,h5,h6,td,th";
const HEADING_SELECTOR = "h1,h2,h3,h4,h5,h6";

/** 归一化选中/上下文文本，剔除渲染换行导致的多余空白。 */
const normalizeWordText = (text: string) => text.replace(/\s+/g, " ").trim();

/** 从选区节点向上找到最近的块级元素（限定在 root 内）。 */
const closestBlock = (root: HTMLElement, node: Node | null): Element | null => {
  const start =
    node?.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : (node?.parentElement ?? null);
  const block = start?.closest(BLOCK_SELECTOR) ?? null;
  return block && root.contains(block) ? block : null;
};

/**
 * 往上寻找最近的标题「文字」；找不到返回空。
 * 搜索严格限定在 root 内部，避免越界扫描到无关 DOM。
 */
const findHeadingText = (root: HTMLElement, block: Element | null): string => {
  let element: Element | null = block;
  while (element && element !== root && root.contains(element)) {
    if (element.matches(HEADING_SELECTOR)) {
      return normalizeWordText(element.textContent ?? "");
    }
    let sibling = element.previousElementSibling;
    while (sibling) {
      if (sibling.matches(HEADING_SELECTOR)) {
        return normalizeWordText(sibling.textContent ?? "");
      }
      const nested = sibling.querySelector(HEADING_SELECTOR);
      if (nested) return normalizeWordText(nested.textContent ?? "");
      sibling = sibling.previousElementSibling;
    }
    element = element.parentElement;
  }
  return "";
};

/** 统计选区范围内的非文本对象（图片/表格/链接）。 */
const collectContains = (
  range: Range,
): WordTextSelectionPayload["contains"] => {
  const fragment = range.cloneContents();
  const images = fragment.querySelectorAll("img").length;
  const tables = fragment.querySelectorAll("table").length;
  const links = Array.from(
    fragment.querySelectorAll("a[href]"),
    (anchor) => (anchor as HTMLAnchorElement).getAttribute("href") ?? "",
  ).filter((href) => href.length > 0);

  if (images === 0 && tables === 0 && links.length === 0) return undefined;
  return {
    ...(images > 0 ? { images } : {}),
    ...(tables > 0 ? { tables } : {}),
    ...(links.length > 0 ? { links } : {}),
  };
};

/**
 * 根据渲染 DOM 的选区构建 Word payload。
 * ⚠️ 除 text 外均为启发式推断（无原始 OOXML 结构），详见 `WordTextSelectionPayload`。
 */
export const buildWordSelectionPayload = (
  root: HTMLElement,
  range: Range,
  text: string,
  viewMode: "layout" | "reading",
): WordTextSelectionPayload => {
  const block = closestBlock(root, range.commonAncestorContainer);
  const paragraph = block ? normalizeWordText(block.textContent ?? "") : "";
  const heading = findHeadingText(root, block);
  const contains = collectContains(range);

  const payload: WordTextSelectionPayload = {
    type: "text",
    text,
    viewMode,
  };
  if (paragraph) {
    payload.context = {
      paragraph,
      ...(heading ? { heading } : {}),
    };
  } else if (heading) {
    payload.context = { paragraph: heading, heading };
  }
  if (contains) payload.contains = contains;
  return payload;
};

let wordSelectionWarned = false;
/** 首次上报 Word 选区时提示上下文为启发式推断，仅提示一次。 */
const warnInferredOnce = () => {
  if (wordSelectionWarned) return;
  wordSelectionWarned = true;
  console.warn(
    "[FileViewer] Word 选区上下文（heading/paragraph 等）来自渲染 DOM 的启发式推断，" +
      "原始 OOXML 结构不可得，可能与原文件不完全一致。",
  );
};

export const WordViewer: FC<Props> = ({
  documentBackdrop = true,
  annotations = [],
  emitSelection,
  fallbackToDownload,
  fileName,
  onLoadingChange,
  initialFit = "fit-page",
  locale,
  pageFlow = "continuous",
  onViewerStateChange,
  prepared,
  registerHandle,
  showMinimap = false,
  viewMode,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const layoutContainerRef = useRef<HTMLDivElement>(null);
  const zoomStageRef = useRef<HTMLDivElement>(null);
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  const readingContainerRef = useRef<HTMLDivElement>(null);
  const renderVersionRef = useRef(0);
  const fallbackToDownloadRef = useRef(fallbackToDownload);
  fallbackToDownloadRef.current = fallbackToDownload;
  const emitSelectionRef = useRef(emitSelection);
  emitSelectionRef.current = emitSelection;

  // Zoom: 0 means "fit page" (auto), otherwise explicit zoom ratio
  const [userZoom, setUserZoom] = useState<number>(0);
  const [autoFitScale, setAutoFitScale] = useState(1);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({
    w: 0,
    h: 0,
  });
  const [degraded, setDegraded] = useState(false);
  const [degradeReason, setDegradeReason] = useState<string>();
  const [readingHtml, setReadingHtml] = useState<string | null>(null);
  const [loadingReading, setLoadingReading] = useState(false);
  const [layoutRendering, setLayoutRendering] = useState(false);
  const [layoutReady, setLayoutReady] = useState(false);
  const [layoutError, setLayoutError] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [previewPages, setPreviewPages] = useState<HTMLElement[]>([]);
  const [activePreviewPage, setActivePreviewPage] = useState(1);
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const mode: Mode = degraded || viewMode === "reading" ? "reading" : "layout";
  const showLayoutLoading =
    mode === "layout" && !layoutError && (!layoutReady || layoutRendering);

  useRendererLoading(
    onLoadingChange,
    mode === "layout"
      ? showLayoutLoading
      : readingHtml === null || loadingReading,
  );

  useEffect(() => {
    void prepared;
    renderVersionRef.current++;
    setUserZoom(0);
    setAutoFitScale(1);
    setStageSize({ h: 0, w: 0 });
    setDegraded(false);
    setDegradeReason(undefined);
    setReadingHtml(null);
    setLoadingReading(false);
    setLayoutRendering(false);
    setLayoutReady(false);
    setLayoutError(false);
    setCurrentPage(1);
    setPageCount(0);
    setPreviewPages([]);
    setActivePreviewPage(1);
    if (layoutContainerRef.current) layoutContainerRef.current.innerHTML = "";
    if (readingContainerRef.current) readingContainerRef.current.innerHTML = "";
  }, [prepared]);

  useEffect(() => {
    if (viewMode !== "layout") return;
    renderVersionRef.current++;
    setDegraded(false);
    setDegradeReason(undefined);
    setReadingHtml(null);
    setLoadingReading(false);
    setLayoutRendering(false);
    setLayoutReady(false);
    setLayoutError(false);
    if (readingContainerRef.current) readingContainerRef.current.innerHTML = "";
  }, [viewMode]);

  const resolveAnnotationRange = useCallback(
    (root: HTMLElement, annotation: FileViewerAnnotation) => {
      const anchor = annotation.anchor as Partial<DOMAnchor>;
      return typeof anchor.xpath === "string" &&
        typeof anchor.startOffset === "number" &&
        typeof anchor.endOffset === "number"
        ? resolveDOMAnchor(root, anchor as DOMAnchor)
        : null;
    },
    [],
  );
  useDOMAnnotations({
    annotations: mode === "layout" ? annotations : [],
    resolveRange: resolveAnnotationRange,
    rootRef: layoutContainerRef,
  });
  useDOMAnnotations({
    annotations: mode === "reading" ? annotations : [],
    resolveRange: resolveAnnotationRange,
    rootRef: readingContainerRef,
  });

  // Native selection → content-level payload. We only capture the selection
  // with DOM APIs; the payload carries semantic text/context, never DOM anchors.
  // Everything except `text` is heuristically inferred (no original OOXML).
  useEffect(() => {
    const emit = emitSelectionRef.current;
    const root =
      mode === "reading"
        ? readingContainerRef.current
        : layoutContainerRef.current;
    if (!emit || !root) return;

    const doc = root.ownerDocument;
    let frame: number | null = null;

    const process = () => {
      frame = null;
      const selection = doc.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        emit(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) {
        emit(null);
        return;
      }
      const text = normalizeWordText(selection.toString());
      if (!text) {
        emit(null);
        return;
      }
      warnInferredOnce();
      const rects = getRangeRects(range);
      emit({
        anchor: rects.length > 0 ? { rects } : undefined,
        fileType: "word",
        payload: buildWordSelectionPayload(root, range, text, mode),
        viewMode: mode,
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
  }, [mode]);

  const currentZoom = userZoom > 0 ? userZoom : autoFitScale;

  const updatePageVisibility = useCallback(
    (activePage = currentPageRef.current) => {
      const container = layoutContainerRef.current;
      if (!container) return 0;
      const pages = container.querySelectorAll<HTMLElement>(
        ".docx-wrapper > section.docx, section.docx, .docx-page",
      );
      pages.forEach((page, index) => {
        const display =
          pageFlow === "page" && index !== activePage - 1 ? "none" : "";
        if (page.style.display !== display) page.style.display = display;
      });
      return pages.length;
    },
    [pageFlow],
  );

  useEffect(() => {
    onViewerStateChange({
      page:
        mode === "layout" && pageCount > 0
          ? {
              current: pageFlow === "page" ? currentPage : activePreviewPage,
              total: pageCount,
            }
          : undefined,
    });
  }, [
    activePreviewPage,
    currentPage,
    mode,
    onViewerStateChange,
    pageCount,
    pageFlow,
  ]);

  const goToPage = useCallback(
    (page: number, behavior: ScrollBehavior = "auto") => {
      const target = Math.min(Math.max(1, page), pageCount);
      if (pageFlow === "page") {
        setCurrentPage(target);
        return;
      }

      const viewport = scrollViewportRef.current;
      const pageElement = previewPages[target - 1];
      if (!viewport || !pageElement) return;
      const top =
        viewport.scrollTop +
        pageElement.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top;
      viewport.scrollTo({ top, behavior });
      setActivePreviewPage(target);
    },
    [pageCount, pageFlow, previewPages],
  );

  // Calculate FitPage scale based on first rendered page dimensions.
  const recalcFitScale = useCallback(() => {
    const viewport = scrollViewportRef.current;
    const container = layoutContainerRef.current;
    if (!viewport || !container) return;

    const pages = container.querySelectorAll<HTMLElement>(
      ".docx-wrapper > section.docx, section.docx, .docx-page",
    );
    const firstPage =
      pages[pageFlow === "page" ? currentPageRef.current - 1 : 0];
    if (!firstPage) return;

    const pageWidth = firstPage.offsetWidth;
    const pageHeight = firstPage.offsetHeight;
    if (pageWidth < 50 || (initialFit === "fit-page" && pageHeight < 50)) {
      return;
    }

    // Store NATURAL content dimensions (used to compute scaled layout box)
    const naturalWidth = container.scrollWidth;
    const naturalHeight = container.scrollHeight;
    setStageSize({ w: naturalWidth, h: naturalHeight });

    // Available space inside the viewport (accounting for padding)
    const cs = getComputedStyle(viewport);
    const padX =
      parseFloat(cs.paddingLeft || "0") + parseFloat(cs.paddingRight || "0");
    const padY =
      parseFloat(cs.paddingTop || "0") + parseFloat(cs.paddingBottom || "0");
    const availableWidth = viewport.clientWidth - padX;
    const preciseFitPage =
      showMinimap && pageFlow === "continuous" && initialFit === "fit-page";
    const styledHeight = Number.parseFloat(cs.height);
    const availableHeight =
      (preciseFitPage && Number.isFinite(styledHeight)
        ? Math.min(viewport.clientHeight, styledHeight)
        : viewport.clientHeight) - padY;

    // Fit so the first page entirely fills the viewport.
    // 无背板时保留缩放精度，避免居中后残留数像素的外围留白。
    setAutoFitScale(
      calculateWordFitScale({
        availableHeight,
        availableWidth,
        documentBackdrop,
        pageHeight,
        pageWidth,
        precision: preciseFitPage ? 1000 : 100,
        strategy: initialFit,
      }),
    );
  }, [initialFit, pageFlow, showMinimap, documentBackdrop]);

  useEffect(() => {
    updatePageVisibility(currentPage);
    const viewport = scrollViewportRef.current;
    if (viewport) {
      viewport.scrollTop = 0;
      viewport.scrollLeft = 0;
    }
    recalcFitScale();
  }, [currentPage, recalcFitScale, updatePageVisibility]);

  // Observe container and page size for auto-fit recalculation
  useEffect(() => {
    if (mode !== "layout" || layoutError || degraded) return;

    const stage = zoomStageRef.current;
    const viewport = scrollViewportRef.current;
    const container = layoutContainerRef.current;
    if (!stage || !viewport || !container) return;

    let raf: ReturnType<typeof requestAnimationFrame>;
    const observedPages = new WeakSet<Element>();
    const observeRenderedPages = () => {
      const pages = Array.from(
        stage.querySelectorAll(
          ".docx-wrapper > section.docx, section.docx, .docx-page",
        ),
      );
      for (const page of pages) {
        if (observedPages.has(page)) continue;
        observedPages.add(page);
        resizeObserver.observe(page);
      }
    };
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        observeRenderedPages();
        recalcFitScale();
      });
    };

    const resizeObserver = new ResizeObserver(schedule);
    resizeObserver.observe(viewport);
    resizeObserver.observe(stage);
    resizeObserver.observe(container);
    schedule();

    // Also observe mutations in case docx-preview adds pages async
    const mutationObserver = new MutationObserver(schedule);
    mutationObserver.observe(stage, { childList: true, subtree: true });

    const winResize = () => schedule();
    window.addEventListener("resize", winResize);

    return () => {
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", winResize);
    };
  }, [mode, layoutError, degraded, recalcFitScale]);

  // Register zoom handle for external toolbar
  useEffect(() => {
    if (mode !== "layout" || degraded) {
      onViewerStateChange({ zoom: undefined });
      registerHandle(null);
      return;
    }

    const zoomState: ViewerZoomState = {
      fit:
        userZoom > 0
          ? "none"
          : initialFit === "fit-width"
            ? "width"
            : "container",
      max: ZOOM_MAX,
      min: ZOOM_MIN,
      value: currentZoom,
    };
    onViewerStateChange({ zoom: zoomState });

    const handle: ViewerHandle = {
      ...(pageCount > 0
        ? {
            page: {
              getState: () => ({
                current: pageFlow === "page" ? currentPage : activePreviewPage,
                total: pageCount,
              }),
              goTo: (page: number) => goToPage(page),
              next: () =>
                goToPage(
                  (pageFlow === "page" ? currentPage : activePreviewPage) + 1,
                ),
              prev: () =>
                goToPage(
                  (pageFlow === "page" ? currentPage : activePreviewPage) - 1,
                ),
            },
          }
        : {}),
      zoom: {
        fitContainer: () => setUserZoom(0),
        fitWidth: () => {
          const viewport = scrollViewportRef.current;
          const container = layoutContainerRef.current;
          const pages = container?.querySelectorAll<HTMLElement>(
            ".docx-wrapper > section.docx, section.docx, .docx-page",
          );
          const firstPage =
            pages?.[pageFlow === "page" ? currentPageRef.current - 1 : 0];
          if (viewport && firstPage) {
            const cs = getComputedStyle(viewport);
            const padX =
              parseFloat(cs.paddingLeft || "0") +
              parseFloat(cs.paddingRight || "0");
            setUserZoom(
              calculateWordFitScale({
                availableHeight: viewport.clientHeight,
                availableWidth: viewport.clientWidth - padX,
                documentBackdrop,
                pageHeight: firstPage.offsetHeight,
                pageWidth: firstPage.offsetWidth,
                strategy: "fit-width",
              }),
            );
          } else {
            setUserZoom(0);
          }
        },
        getState: () => zoomState,
        reset: () => {
          setUserZoom(0);
          recalcFitScale();
        },
        zoomIn: () =>
          setUserZoom((prev) => {
            const base = prev > 0 ? prev : autoFitScale;
            return Math.min(
              ZOOM_MAX,
              Math.round((base + ZOOM_STEP) * 100) / 100,
            );
          }),
        zoomOut: () =>
          setUserZoom((prev) => {
            const base = prev > 0 ? prev : autoFitScale;
            return Math.max(
              ZOOM_MIN,
              Math.round((base - ZOOM_STEP) * 100) / 100,
            );
          }),
        zoomTo: (scale: number) =>
          setUserZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale))),
      },
    };

    registerHandle(handle);
    return () => registerHandle(null);
  }, [
    mode,
    degraded,
    userZoom,
    autoFitScale,
    currentZoom,
    onViewerStateChange,
    registerHandle,
    initialFit,
    documentBackdrop,
    recalcFitScale,
    currentPage,
    activePreviewPage,
    pageCount,
    pageFlow,
    goToPage,
  ]);

  const loadReadingMode = useCallback(
    async (version: number) => {
      if (!prepared) return;
      setLoadingReading(true);
      try {
        const [mammothModule, DOMPurifyModule] = await Promise.all([
          import("mammoth"),
          import("dompurify"),
        ]);
        if (version !== renderVersionRef.current) return;

        const mammoth = mammothModule.default ?? mammothModule;
        const DOMPurify = DOMPurifyModule.default ?? DOMPurifyModule;

        const buffer = await prepared.blob.arrayBuffer();
        const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
        const cleanHtml = DOMPurify.sanitize(result.value, {
          FORBID_TAGS: ["script", "iframe", "object", "embed", "style"],
          FORBID_ATTR: ["onerror", "onload", "onclick"],
        });

        if (version !== renderVersionRef.current) return;

        if (!hasReadableContent(cleanHtml)) {
          fallbackToDownloadRef.current("corrupt-or-unsupported-docx");
          return;
        }

        setReadingHtml(cleanHtml);
      } catch {
        if (version !== renderVersionRef.current) return;
        fallbackToDownloadRef.current("corrupt-or-unsupported-docx");
      } finally {
        if (version === renderVersionRef.current) setLoadingReading(false);
      }
    },
    [prepared],
  );

  useEffect(() => {
    if (!prepared || mode !== "layout" || layoutError) return;

    const version = ++renderVersionRef.current;
    const container = layoutContainerRef.current;
    if (!container) return;

    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout>;
    let readyTimerId: ReturnType<typeof setTimeout> | undefined;
    let layoutMutationObserver: MutationObserver | undefined;

    const revealFirstLayoutPage = () => {
      if (cancelled || version !== renderVersionRef.current || layoutError)
        return;

      const visiblePageCount = updatePageVisibility();
      if (visiblePageCount > 0) setPageCount(visiblePageCount);

      const pageElements = container.querySelectorAll(
        "section.docx, .docx-page",
      );
      if (pageElements.length === 0) return;

      const visibleText = (container.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const hasImages = container.querySelectorAll("img").length > 0;
      const hasTables = container.querySelectorAll("table").length > 0;
      const hasVisibleDocument =
        visibleText.length > 10 || hasImages || hasTables;
      if (!hasVisibleDocument) return;

      clearTimeout(readyTimerId);
      readyTimerId = setTimeout(() => {
        if (cancelled || version !== renderVersionRef.current) return;
        setLayoutReady(true);
        setLayoutRendering(false);
      }, LAYOUT_READY_DELAY_MS);
    };

    const render = async () => {
      try {
        setLayoutRendering(true);
        const [docxPreview, arrayBuffer] = await Promise.all([
          import("docx-preview"),
          prepared.blob.arrayBuffer(),
        ]);
        if (cancelled || version !== renderVersionRef.current) return;

        container.innerHTML = "";

        layoutMutationObserver = new MutationObserver(revealFirstLayoutPage);
        layoutMutationObserver.observe(container, {
          childList: true,
          subtree: true,
        });

        const timeoutMs = DOCX_RUNTIME_LIMITS.renderTimeoutMs;
        const renderPromise = docxPreview.renderAsync(
          arrayBuffer,
          container,
          undefined,
          {
            breakPages: true,
            ignoreFonts: false,
            inWrapper: true,
            renderFooters: true,
            renderFootnotes: true,
            renderHeaders: true,
            useBase64URL: true,
          },
        );

        timeoutId = setTimeout(() => {
          if (!cancelled) {
            cancelled = true;
            setLayoutRendering(false);
            setLayoutReady(false);
            setLayoutError(true);
            setDegraded(true);
            setDegradeReason("版式渲染超时");
            onViewerStateChange({ viewMode: "reading" });
            loadReadingMode(version);
          }
        }, timeoutMs);

        await renderPromise;
        clearTimeout(timeoutId);
        layoutMutationObserver.disconnect();

        if (cancelled || version !== renderVersionRef.current) return;
        revealFirstLayoutPage();

        const pageElements = container.querySelectorAll<HTMLElement>(
          "section.docx, .docx-page",
        );
        const pageCount = pageElements.length || 1;
        updatePageVisibility();
        setPageCount(pageCount);
        const visibleText = (container.textContent ?? "")
          .replace(/\s+/g, " ")
          .trim();
        const hasImages = container.querySelectorAll("img").length > 0;
        const hasTables = container.querySelectorAll("table").length > 0;
        const hasContent = visibleText.length > 10 || hasImages || hasTables;

        if (!hasContent) {
          container.innerHTML = "";
          setLayoutRendering(false);
          setLayoutReady(false);
          setLayoutError(true);
          setDegraded(true);
          setDegradeReason("版式渲染无内容");
          onViewerStateChange({ viewMode: "reading" });
          loadReadingMode(version);
          return;
        }

        const quality = computeQuality(
          prepared.sourceText,
          visibleText,
          pageCount,
        );

        if (quality.degraded) {
          container.innerHTML = "";
          setLayoutRendering(false);
          setLayoutReady(false);
          setLayoutError(true);
          setDegraded(true);
          setDegradeReason(quality.reason);
          onViewerStateChange({ viewMode: "reading" });
          loadReadingMode(version);
        } else {
          setPreviewPages(Array.from(pageElements));
          // Trigger fit calculation after render settles
          requestAnimationFrame(recalcFitScale);
          setTimeout(recalcFitScale, 300);
          revealFirstLayoutPage();
        }
      } catch {
        if (cancelled || version !== renderVersionRef.current) return;
        clearTimeout(timeoutId);
        layoutMutationObserver?.disconnect();
        setLayoutRendering(false);
        setLayoutReady(false);
        setLayoutError(true);
        setDegraded(true);
        setDegradeReason("版式渲染失败");
        onViewerStateChange({ viewMode: "reading" });
        loadReadingMode(version);
      }
    };

    render();

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      clearTimeout(readyTimerId);
      layoutMutationObserver?.disconnect();
      setLayoutRendering(false);
      setLayoutReady(false);
      if (container) container.innerHTML = "";
    };
  }, [
    prepared,
    mode,
    layoutError,
    loadReadingMode,
    onViewerStateChange,
    recalcFitScale,
    updatePageVisibility,
  ]);

  useEffect(() => {
    if (mode === "reading" && !readingHtml && !loadingReading) {
      loadReadingMode(++renderVersionRef.current);
    }
  }, [mode, readingHtml, loadingReading, loadReadingMode]);

  useEffect(() => {
    return () => {
      renderVersionRef.current++;
    };
  }, []);

  useEffect(() => {
    if (mode === "reading" && readingContainerRef.current && readingHtml) {
      readingContainerRef.current.innerHTML = readingHtml;
    }
  }, [mode, readingHtml]);

  const minimapEnabled =
    showMinimap && pageFlow === "continuous" && mode === "layout";

  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (
      mode !== "layout" ||
      pageFlow !== "continuous" ||
      !viewport ||
      previewPages.length === 0
    )
      return;
    let frame = 0;
    const syncCurrentPage = () => {
      const threshold =
        viewport.getBoundingClientRect().top + viewport.clientHeight * 0.3;
      const index = previewPages.findIndex(
        (page) => page.getBoundingClientRect().bottom > threshold,
      );
      setActivePreviewPage(index < 0 ? previewPages.length : index + 1);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(syncCurrentPage);
    };
    viewport.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = new ResizeObserver(schedule);
    if (minimapEnabled) observer.observe(viewport);
    if (zoomStageRef.current) observer.observe(zoomStageRef.current);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer.disconnect();
    };
  }, [minimapEnabled, mode, pageFlow, previewPages]);

  if (!prepared) return null;

  const layoutViewport = (
    <div
      ref={scrollViewportRef}
      className={`${prefixCls}-word__layout-viewport`}
      style={{ display: mode === "layout" && !layoutError ? "flex" : "none" }}
    >
      <div
        ref={zoomStageRef}
        className={`${prefixCls}-word__zoom-stage`}
        style={{
          width: stageSize.w
            ? `${Math.floor(stageSize.w * currentZoom)}px`
            : undefined,
          height: stageSize.h
            ? `${Math.floor(stageSize.h * currentZoom)}px`
            : undefined,
        }}
      >
        <div
          ref={layoutContainerRef}
          className={`${prefixCls}-word__layout`}
          style={{
            width: stageSize.w ? `${stageSize.w}px` : undefined,
            height: stageSize.h ? `${stageSize.h}px` : undefined,
            transform: `scale(${currentZoom})`,
          }}
        />
      </div>
    </div>
  );

  return (
    <div
      className={`${prefixCls}-word`}
      data-file-viewer-word
      data-initial-fit={initialFit}
      data-page-flow={pageFlow}
      data-document-backdrop={documentBackdrop}
      role="region"
      aria-label={fileName}
    >
      {degraded && degradeReason && (
        <div className={`${prefixCls}-word__degrade-notice`}>
          版式预览异常（{degradeReason}），已自动切换到阅读模式
        </div>
      )}

      {minimapEnabled ? (
        <div className={`${prefixCls}-word__content`}>
          {previewPages.length > 0 && !layoutError && (
            <PageMinimap
              current={activePreviewPage}
              items={previewPages.map((page, index) => ({
                aspectRatio:
                  (page.offsetWidth || 816) / (page.offsetHeight || 1056),
                key: index,
              }))}
              locale={locale}
              onSelect={(index) => goToPage(index + 1, "smooth")}
              renderPreview={(index) => (
                <WordThumbnail page={previewPages[index]} />
              )}
            />
          )}
          {layoutViewport}
        </div>
      ) : (
        layoutViewport
      )}

      {mode === "reading" && (
        <div
          ref={readingContainerRef}
          className={`${prefixCls}-word__reading`}
        />
      )}
      <div className={`${prefixCls}-word__notice`}>
        {mode === "layout"
          ? "版式、字体、分页或复杂对象可能与原文件不一致"
          : "仅保证内容可读，不保留原始分页和精确布局"}
      </div>
    </div>
  );
};

export const createWordViewerComponent = (
  {
    documentBackdrop = true,
    initialFit,
    pageFlow,
    showMinimap,
  }: Pick<Props, "documentBackdrop"> &
    Required<Pick<Props, "initialFit" | "pageFlow" | "showMinimap">>,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps<PreparedWord>> => {
  const ConfiguredWordViewer: FC<ContentRendererProps<PreparedWord>> = (
    props,
  ) => (
    <WordViewer
      {...props}
      documentBackdrop={documentBackdrop}
      emitSelection={emitSelection}
      initialFit={initialFit}
      pageFlow={pageFlow}
      showMinimap={showMinimap}
    />
  );
  ConfiguredWordViewer.displayName = "ConfiguredWordViewer";
  return ConfiguredWordViewer;
};

export default WordViewer;
