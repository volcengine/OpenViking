/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import { createPluginRegistration, type PluginRegistry } from "@embedpdf/core";
import { EmbedPDF } from "@embedpdf/core/react";
import {
  ignore,
  PdfErrorCode,
  type PdfEngine,
  type PdfDocumentObject,
  type PdfPageObject,
  type PdfPageGeometry,
  type PdfTask,
  type SearchAllPagesResult,
} from "@embedpdf/models";
import {
  DocumentContext,
  type DocumentManagerPlugin,
  DocumentManagerPluginPackage,
} from "@embedpdf/plugin-document-manager/react";
import {
  PagePointerProvider,
  InteractionManagerPluginPackage,
} from "@embedpdf/plugin-interaction-manager/react";
import {
  RenderLayer,
  RenderPluginPackage,
} from "@embedpdf/plugin-render/react";
import {
  Scroller,
  type PageLayout,
  ScrollPluginPackage,
  ScrollStrategy,
  useScroll,
} from "@embedpdf/plugin-scroll/react";
import {
  SearchLayer,
  SearchPluginPackage,
  useSearch,
} from "@embedpdf/plugin-search/react";
import {
  rectsWithinSlice,
  type SelectionDocumentState,
} from "@embedpdf/plugin-selection";
import {
  SelectionLayer,
  SelectionPluginPackage,
  useSelectionCapability,
} from "@embedpdf/plugin-selection/react";
import {
  Viewport,
  ViewportPluginPackage,
  useViewportCapability,
} from "@embedpdf/plugin-viewport/react";
import {
  ZoomGestureWrapper,
  ZoomMode,
  ZoomPluginPackage,
  useZoom,
  useZoomCapability,
} from "@embedpdf/plugin-zoom/react";
import {
  createContext,
  useContext,
  type FC,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  ContentRendererProps,
  FileViewerAnnotation,
  FileViewerSelection,
  PDFAnchor,
  PDFRect,
  PageFitStrategy,
  ViewerHandle,
  ViewerSearchState,
  ViewerZoomState,
} from "../../core/types";
import {
  ANNOTATION_COLOR_CSS_VALUE,
  getSafeAnnotationColor,
} from "../../shared";
import { PageMinimap } from "../../shared/PageMinimap";
import { classifyPdfError } from "./errors";
import { resolvePdfiumEngineConfig } from "./resources";
import type { PdfTextSelectionPayload } from "./types";

interface Props extends ContentRendererProps {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  documentBackdrop?: boolean;
  initialFit?: PageFitStrategy;
  pageFlow?: "page" | "continuous";
  showMinimap?: boolean;
}

interface PdfBuffer {
  bytes: ArrayBuffer;
  name: string;
  pageGapZoom?: number;
}

const PdfFirstFrameContext = createContext<(() => void) | undefined>(undefined);

const DOCUMENT_ID = "file-viewer-pdf";
const WORKER_OPEN_TIMEOUT_MS = 30_000;
export const PDF_MIN_ZOOM = 0.1;
const CANCELLED_REASON = {
  code: PdfErrorCode.Cancelled,
  message: "PDF operation cancelled",
} as const;

export const PDF_PLUGIN_NAMES = [
  "document-manager",
  "viewport",
  "scroll",
  "render",
  "zoom",
  "search",
  "interaction-manager",
  "selection",
] as const;

export const getPdfZoomMode = (strategy?: PageFitStrategy) =>
  strategy === "fit-width" ? ZoomMode.FitWidth : ZoomMode.FitPage;

export const getPdfLayoutPageGap = (pageGap: number, zoom: number) =>
  Number.isFinite(zoom) && zoom > 0 ? pageGap / zoom : pageGap;

export const createPdfPluginRegistrations = (
  initialFit: PageFitStrategy = "fit-page",
  pageGap = 0,
  viewportGap = 10,
  documentBackdrop = true,
) => [
  createPluginRegistration(DocumentManagerPluginPackage, {
    maxDocuments: 1,
  }),
  createPluginRegistration(ViewportPluginPackage, {
    viewportGap: documentBackdrop ? viewportGap : 0,
  }),
  createPluginRegistration(ScrollPluginPackage, {
    defaultBufferSize: 0,
    defaultPageGap: pageGap,
    defaultStrategy: ScrollStrategy.Vertical,
  }),
  createPluginRegistration(RenderPluginPackage),
  createPluginRegistration(ZoomPluginPackage, {
    defaultZoomLevel: getPdfZoomMode(initialFit),
    maxZoom: 4,
    minZoom: PDF_MIN_ZOOM,
    zoomStep: 0.05,
  }),
  createPluginRegistration(SearchPluginPackage, {
    showAllResults: true,
  }),
  createPluginRegistration(InteractionManagerPluginPackage),
  createPluginRegistration(SelectionPluginPackage),
];

const disposePdfEngine = (engine: PdfEngine) => {
  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    if (fallbackTimer) clearTimeout(fallbackTimer);
    engine.destroy?.().wait(ignore, ignore);
  };

  const fallbackTimer = setTimeout(destroy, 1_000);
  engine.closeAllDocuments().wait(destroy, destroy);
};

const toPdfRendererError = (reason: unknown, fallbackMessage: string) =>
  reason instanceof Error ? reason : new Error(fallbackMessage);

const handlePdfFailure = (
  reason: unknown,
  fallbackToDownload: Props["fallbackToDownload"],
  reportError: Props["reportError"],
) => {
  const classified = classifyPdfError(reason);
  if (classified.kind === "download") {
    fallbackToDownload(classified.reason);
    return;
  }
  if (classified.kind === "cancelled" || classified.kind === "page") return;
  reportError(classified.error);
};

const usePdfiumWorkerEngine = () => {
  const [engine, setEngine] = useState<PdfEngine | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let active = true;
    let currentEngine: PdfEngine | null = null;
    setEngine(null);
    setError(null);
    setIsLoading(true);

    void import("@embedpdf/engines/pdfium-worker-engine")
      .then(async ({ createPdfiumEngine }) => {
        const config = resolvePdfiumEngineConfig(window.location.href);
        const nextEngine = await createPdfiumEngine(config.wasmUrl, {
          encoderPoolSize: config.encoderPoolSize,
          fontFallback: config.fontFallback,
        });
        if (!active) {
          nextEngine.destroy?.().wait(ignore, ignore);
          return;
        }
        currentEngine = nextEngine;
        setEngine(nextEngine);
        setIsLoading(false);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setError(
          toPdfRendererError(reason, "Failed to initialize PDF renderer"),
        );
        setIsLoading(false);
      });

    return () => {
      active = false;
      if (currentEngine) disposePdfEngine(currentEngine);
    };
  }, []);

  return { engine, error, isLoading };
};

const useProgressiveDpr = (rootRef: RefObject<HTMLDivElement | null>) => {
  const [dpr, setDpr] = useState(1);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof MutationObserver === "undefined") return;
    let upgradeTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let image: HTMLImageElement | null = null;
    let observed = false;

    const upgrade = () => {
      setDpr(Math.max(1, window.devicePixelRatio || 1));
    };
    const scheduleUpgrade = () => {
      if (observed) return;
      observed = true;
      observer.disconnect();
      upgradeTimer = setTimeout(upgrade, 250);
      deadlineTimer = setTimeout(upgrade, 1_000);
    };
    const observeImage = () => {
      image = root.querySelector("img");
      if (!image) return false;
      if (image.complete && image.naturalWidth > 0) {
        scheduleUpgrade();
      } else {
        image.addEventListener("load", scheduleUpgrade, { once: true });
      }
      return true;
    };
    const observer = new MutationObserver(() => {
      observeImage();
    });
    if (!observeImage()) {
      observer.observe(root, { childList: true, subtree: true });
    }

    return () => {
      observer.disconnect();
      image?.removeEventListener("load", scheduleUpgrade);
      if (upgradeTimer) clearTimeout(upgradeTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
    };
  }, [rootRef]);

  return dpr;
};

interface ResolvedPdfAnnotation {
  color: string;
  id: string;
  rects: readonly PDFRect[];
}

export const resolvePdfAnnotationsForPage = (
  annotations: readonly FileViewerAnnotation[],
  pageIndex: number,
  geometry?: PdfPageGeometry,
): ResolvedPdfAnnotation[] =>
  annotations.flatMap((annotation) => {
    const anchor = annotation.anchor as Partial<PDFAnchor>;
    if (anchor.page !== pageIndex + 1) return [];
    const rects = anchor.rects
      ? anchor.rects
      : geometry && anchor.glyphRange
        ? rectsWithinSlice(
            geometry,
            anchor.glyphRange.start,
            Math.max(anchor.glyphRange.start, anchor.glyphRange.end - 1),
          ).map((rect) => ({
            height: rect.size.height,
            width: rect.size.width,
            x: rect.origin.x,
            y: rect.origin.y,
          }))
        : [];
    if (rects.length === 0) return [];
    return [
      {
        color: getSafeAnnotationColor(
          annotation.color,
          ANNOTATION_COLOR_CSS_VALUE,
        ),
        id: annotation.id,
        rects,
      },
    ];
  });

const PDF_ANNOTATION_GEOMETRY_WAIT_FRAMES = 60;

export const shouldWaitForPdfAnnotationGeometry = (
  annotations: readonly FileViewerAnnotation[],
  pageIndex: number,
  geometry?: PdfPageGeometry,
) => {
  if (geometry) return false;
  return annotations.some((annotation) => {
    const anchor = annotation.anchor as Partial<PDFAnchor>;
    return (
      anchor.page === pageIndex + 1 &&
      !anchor.rects &&
      Boolean(anchor.glyphRange)
    );
  });
};

const PdfAnnotationLayer: FC<{
  annotations: readonly FileViewerAnnotation[];
  documentId: string;
  pageIndex: number;
}> = ({ annotations, documentId, pageIndex }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const { provides: selection } = useSelectionCapability();
  const { state: zoomState } = useZoom(documentId);
  const [resolved, setResolved] = useState<ResolvedPdfAnnotation[]>([]);

  useEffect(() => {
    let frame = 0;
    let waitFrames = 0;
    let active = true;
    const resolve = () => {
      const geometry = selection?.forDocument(documentId).getState().geometry[
        pageIndex
      ];
      const next = resolvePdfAnnotationsForPage(
        annotations,
        pageIndex,
        geometry,
      );
      const shouldWait =
        selection &&
        waitFrames < PDF_ANNOTATION_GEOMETRY_WAIT_FRAMES &&
        shouldWaitForPdfAnnotationGeometry(annotations, pageIndex, geometry);
      if (next.length > 0 || !shouldWait) {
        if (active) {
          setResolved((current) =>
            current.length === 0 && next.length === 0 ? current : next,
          );
        }
        return;
      }
      waitFrames += 1;
      frame = requestAnimationFrame(resolve);
    };
    resolve();
    return () => {
      active = false;
      cancelAnimationFrame(frame);
    };
  }, [annotations, documentId, pageIndex, selection]);

  return (
    <div
      aria-hidden="true"
      className={`${prefixCls}-pdf__annotations`}
      data-annotation-overlay
    >
      {resolved.flatMap((annotation) =>
        annotation.rects.map((rect, index) => (
          <span
            className={`${prefixCls}-pdf__annotation`}
            key={`${annotation.id}-${index}`}
            style={{
              backgroundColor: annotation.color,
              height: rect.height * zoomState.currentZoomLevel,
              left: rect.x * zoomState.currentZoomLevel,
              top: rect.y * zoomState.currentZoomLevel,
              width: rect.width * zoomState.currentZoomLevel,
            }}
          />
        )),
      )}
    </div>
  );
};

const PdfPageView: FC<{
  annotations: readonly FileViewerAnnotation[];
  documentId: string;
  pageIndex: number;
}> = ({ annotations, documentId, pageIndex }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const onFirstFrame = useContext(PdfFirstFrameContext);
  const rootRef = useRef<HTMLDivElement>(null);
  const dpr = useProgressiveDpr(rootRef);

  return (
    <PagePointerProvider documentId={documentId} pageIndex={pageIndex}>
      <div
        className={`${prefixCls}-pdf__page`}
        data-file-viewer-pdf-page
        data-page={pageIndex + 1}
        ref={rootRef}
      >
        <RenderLayer
          onLoad={onFirstFrame}
          className={`${prefixCls}-pdf__render-layer`}
          documentId={documentId}
          dpr={dpr}
          draggable={false}
          pageIndex={pageIndex}
        />
        <SelectionLayer
          documentId={documentId}
          pageIndex={pageIndex}
          textStyle={{ background: "Highlight" }}
        />
        <SearchLayer documentId={documentId} pageIndex={pageIndex} />
        <PdfAnnotationLayer
          annotations={annotations}
          documentId={documentId}
          pageIndex={pageIndex}
        />
      </div>
    </PagePointerProvider>
  );
};

const getZoomFit = (zoomLevel: number | ZoomMode): ViewerZoomState["fit"] => {
  if (zoomLevel === ZoomMode.FitPage) return "container";
  if (zoomLevel === ZoomMode.FitWidth) return "width";
  return "none";
};

const PdfToolbarBridge: FC<
  Pick<Props, "onViewerStateChange" | "registerHandle"> & {
    documentId: string;
    initialFit?: PageFitStrategy;
  }
> = ({ documentId, initialFit, onViewerStateChange, registerHandle }) => {
  const { provides: scroll, state: scrollState } = useScroll(documentId);
  const { provides: zoom, state: zoomPluginState } = useZoom(documentId);
  const { provides: search, state: searchPluginState } = useSearch(documentId);
  const searchTaskRef = useRef<PdfTask<SearchAllPagesResult> | null>(null);
  const [searchUnavailable, setSearchUnavailable] = useState(false);

  const pageState = useMemo(
    () => ({
      current: Math.max(1, scrollState.currentPage || 1),
      total: scrollState.totalPages,
    }),
    [scrollState.currentPage, scrollState.totalPages],
  );
  const zoomState = useMemo<ViewerZoomState>(
    () => ({
      fit: getZoomFit(zoomPluginState.zoomLevel),
      max: 4,
      min: PDF_MIN_ZOOM,
      value: zoomPluginState.currentZoomLevel || 1,
    }),
    [zoomPluginState.currentZoomLevel, zoomPluginState.zoomLevel],
  );
  const searchState = useMemo<ViewerSearchState>(
    () => ({
      current:
        searchPluginState.total > 0
          ? searchPluginState.activeResultIndex + 1
          : 0,
      status: searchUnavailable
        ? "unavailable"
        : searchPluginState.loading
          ? "searching"
          : searchPluginState.active
            ? "ready"
            : "idle",
      total: searchPluginState.total,
    }),
    [
      searchPluginState.active,
      searchPluginState.activeResultIndex,
      searchPluginState.loading,
      searchPluginState.total,
      searchUnavailable,
    ],
  );

  useEffect(() => {
    onViewerStateChange({
      page: pageState,
      search: searchState,
      zoom: zoomState,
    });
  }, [onViewerStateChange, pageState, searchState, zoomState]);

  const pageStateRef = useRef(pageState);
  const searchStateRef = useRef(searchState);
  const zoomStateRef = useRef(zoomState);
  const scrollRef = useRef(scroll);
  const searchRef = useRef(search);
  const zoomRef = useRef(zoom);
  pageStateRef.current = pageState;
  searchStateRef.current = searchState;
  zoomStateRef.current = zoomState;
  scrollRef.current = scroll;
  searchRef.current = search;
  zoomRef.current = zoom;

  useEffect(() => {
    const cancelSearch = () => {
      const task = searchTaskRef.current;
      if (task) {
        task.abort(CANCELLED_REASON);
        searchTaskRef.current = null;
      }
      searchRef.current?.stopSearch();
    };
    const handle: ViewerHandle = {
      page: {
        getState: () => pageStateRef.current,
        goTo: (page) => {
          const currentScroll = scrollRef.current;
          const currentState = pageStateRef.current;
          if (!currentScroll || currentState.total === 0) return;
          currentScroll.scrollToPage({
            pageNumber: Math.min(Math.max(1, page), currentState.total),
          });
        },
        next: () => scrollRef.current?.scrollToNextPage(),
        prev: () => scrollRef.current?.scrollToPreviousPage(),
      },
      search: {
        clear: () => {
          cancelSearch();
          setSearchUnavailable(false);
        },
        getState: () => searchStateRef.current,
        next: () => {
          searchRef.current?.nextResult();
        },
        prev: () => {
          searchRef.current?.previousResult();
        },
        query: (query) => {
          cancelSearch();
          setSearchUnavailable(false);
          const currentSearch = searchRef.current;
          if (!currentSearch || !query) return;
          currentSearch.startSearch();
          const task = currentSearch.searchAllPages(query);
          searchTaskRef.current = task;
          void task.toPromise().catch((error: unknown) => {
            const classified = classifyPdfError(error);
            if (classified.kind === "cancelled") return;
            setSearchUnavailable(true);
          });
        },
      },
      zoom: {
        fitContainer: () => zoomRef.current?.requestZoom(ZoomMode.FitPage),
        fitWidth: () => zoomRef.current?.requestZoom(ZoomMode.FitWidth),
        getState: () => zoomStateRef.current,
        reset: () => zoomRef.current?.requestZoom(getPdfZoomMode(initialFit)),
        zoomIn: () => zoomRef.current?.zoomIn(),
        zoomOut: () => zoomRef.current?.zoomOut(),
        zoomTo: (scale) =>
          zoomRef.current?.requestZoom(
            Math.min(Math.max(scale, PDF_MIN_ZOOM), 4),
          ),
      },
    };
    registerHandle(handle);
    return () => {
      cancelSearch();
      registerHandle(null);
    };
  }, [initialFit, registerHandle]);

  return null;
};

const PdfInitialZoomBridge: FC<{
  documentId: string;
  initialFit?: PageFitStrategy;
  onInitialZoom: (zoom: number) => void;
}> = ({ documentId, initialFit, onInitialZoom }) => {
  const { provides: viewport } = useViewportCapability();
  const { provides: zoom } = useZoomCapability();

  useEffect(() => {
    if (!viewport || !zoom) return;
    const zoomMode = getPdfZoomMode(initialFit);
    const zoomScope = zoom.forDocument(documentId);
    const unsubscribeZoom = zoomScope.onZoomChange((event) => {
      if (event.level === zoomMode) {
        onInitialZoom(event.newZoom);
      }
    });

    const requestInitialZoom = () => {
      const metrics = viewport.forDocument(documentId).getMetrics();
      if (metrics.clientWidth === 0 || metrics.clientHeight === 0) return false;
      zoomScope.requestZoom(zoomMode, {
        vx: metrics.clientWidth / 2,
        vy: 0,
      });
      return true;
    };

    let unsubscribeViewport = () => {};
    if (!requestInitialZoom()) {
      unsubscribeViewport = viewport.onViewportResize((event) => {
        if (event.documentId !== documentId) return;
        if (
          event.metrics.clientWidth === 0 ||
          event.metrics.clientHeight === 0
        ) {
          return;
        }
        zoomScope.requestZoom(zoomMode, {
          vx: event.metrics.clientWidth / 2,
          vy: 0,
        });
        unsubscribeViewport();
      });
    }
    return () => {
      unsubscribeViewport();
      unsubscribeZoom();
    };
  }, [documentId, initialFit, onInitialZoom, viewport, zoom]);

  return null;
};

const copyPdfSelectionState = (state: SelectionDocumentState) => ({
  rects: Object.fromEntries(
    Object.entries(state.rects).map(([page, rects]) => [
      page,
      rects.map((rect) => ({
        origin: { ...rect.origin },
        size: { ...rect.size },
      })),
    ]),
  ),
  selection: state.selection
    ? {
        end: { ...state.selection.end },
        start: { ...state.selection.start },
      }
    : null,
  slices: Object.fromEntries(
    Object.entries(state.slices).map(([page, slice]) => [page, { ...slice }]),
  ),
});

type PdfSelectionSnapshot = ReturnType<typeof copyPdfSelectionState>;

export const createPdfSelectionPayload = (
  state: PdfSelectionSnapshot,
  selectedText: readonly string[],
): PdfTextSelectionPayload | null => {
  if (!state.selection) return null;
  const pages = Object.keys(state.slices)
    .map(Number)
    .filter(Number.isInteger)
    .sort((a, b) => a - b);
  if (pages.length === 0) return null;

  const ranges = pages.map((pageIndex, index) => {
    const slice = state.slices[pageIndex]!;
    return {
      end: slice.start + slice.count,
      page: pageIndex + 1,
      rects: (state.rects[pageIndex] ?? []).map((rect) => ({
        height: rect.size.height,
        width: rect.size.width,
        x: rect.origin.x,
        y: rect.origin.y,
      })),
      start: slice.start,
      text: selectedText[index] ?? "",
    };
  });
  return {
    ranges,
    text: ranges.map(({ text }) => text).join("\n"),
    type: "pdf-text",
  };
};

const toDomRect = ({ height, width, x, y }: PDFRect): DOMRectReadOnly => {
  if (typeof DOMRectReadOnly !== "undefined" && DOMRectReadOnly.fromRect) {
    return DOMRectReadOnly.fromRect({ height, width, x, y });
  }
  return {
    bottom: y + height,
    height,
    left: x,
    right: x + width,
    toJSON: () => ({ height, width, x, y }),
    top: y,
    width,
    x,
    y,
  } as DOMRectReadOnly;
};

export const resolvePdfSelectionAnchor = (
  payload: PdfTextSelectionPayload,
  root: HTMLElement | null,
  zoom: number,
): FileViewerSelection["anchor"] | undefined => {
  if (!root || !Number.isFinite(zoom) || zoom <= 0) return undefined;
  const rects = payload.ranges.flatMap((range) => {
    const page = root.querySelector<HTMLElement>(
      `[data-file-viewer-pdf-page][data-page="${range.page}"]`,
    );
    if (!page) return [];
    const bounds = page.getBoundingClientRect();
    return range.rects.map((rect) =>
      toDomRect({
        height: rect.height * zoom,
        width: rect.width * zoom,
        x: bounds.left + rect.x * zoom,
        y: bounds.top + rect.y * zoom,
      }),
    );
  });
  return rects.length > 0 ? { rects } : undefined;
};

const PdfSelectionBridge: FC<{
  documentId: string;
  emitSelection?: (selection: FileViewerSelection | null) => void;
  rootRef: RefObject<HTMLDivElement | null>;
}> = ({ documentId, emitSelection, rootRef }) => {
  const { provides: selection } = useSelectionCapability();
  const { state: zoomState } = useZoom(documentId);
  const generationRef = useRef(0);
  const zoomRef = useRef(zoomState.currentZoomLevel);
  zoomRef.current = zoomState.currentZoomLevel;

  useEffect(() => {
    if (!emitSelection || !selection) return;
    const scope = selection.forDocument(documentId);
    const invalidate = () => {
      generationRef.current += 1;
    };
    const unsubscribeChange = scope.onSelectionChange((range) => {
      invalidate();
      if (!range) emitSelection(null);
    });
    const unsubscribeEnd = scope.onEndSelection(() => {
      const generation = ++generationRef.current;
      const snapshot = copyPdfSelectionState(scope.getState());
      if (!snapshot.selection) {
        emitSelection(null);
        return;
      }
      const finish = (texts: readonly string[]) => {
        if (generation !== generationRef.current) return;
        const payload = createPdfSelectionPayload(snapshot, texts);
        if (!payload) {
          emitSelection(null);
          return;
        }
        emitSelection({
          anchor: resolvePdfSelectionAnchor(
            payload,
            rootRef.current,
            zoomRef.current,
          ),
          fileType: "pdf",
          payload,
          viewMode: "preview",
        });
      };
      scope.getSelectedText().wait(finish, () => finish([]));
    });
    const unsubscribeEmptySpaceClick = scope.onEmptySpaceClick(invalidate);
    return () => {
      invalidate();
      unsubscribeChange();
      unsubscribeEnd();
      unsubscribeEmptySpaceClick();
    };
  }, [documentId, emitSelection, rootRef, selection]);

  return null;
};

const PdfDocumentError: FC<
  Pick<Props, "fallbackToDownload" | "reportError"> & {
    code?: PdfErrorCode;
    message: string;
  }
> = ({ code, fallbackToDownload, message, reportError }) => {
  useEffect(() => {
    handlePdfFailure(
      { code: code ?? PdfErrorCode.Unknown, message },
      fallbackToDownload,
      reportError,
    );
  }, [code, fallbackToDownload, message, reportError]);

  return null;
};

const PdfSinglePage: FC<{
  annotations: readonly FileViewerAnnotation[];
  documentId: string;
  pages: readonly PdfPageObject[];
}> = ({ annotations, documentId, pages }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const { state: scrollState } = useScroll(documentId);
  const { state: zoomState } = useZoom(documentId);
  const pageIndex = Math.min(
    Math.max(0, (scrollState.currentPage || 1) - 1),
    pages.length - 1,
  );
  const page = pages[pageIndex];
  if (!page) return null;

  const rotated = page.rotation % 2 === 1;
  const scale = zoomState.currentZoomLevel || 1;
  const width = (rotated ? page.size.height : page.size.width) * scale;
  const height = (rotated ? page.size.width : page.size.height) * scale;

  return (
    <div className={`${prefixCls}-pdf__single-page`} data-page={pageIndex + 1}>
      <ZoomGestureWrapper
        className={`${prefixCls}-pdf__single-page-gesture`}
        documentId={documentId}
      >
        <div
          className={`${prefixCls}-pdf__single-page-sheet`}
          style={{ width, height }}
        >
          <PdfPageView
            annotations={annotations}
            documentId={documentId}
            pageIndex={pageIndex}
          />
        </div>
      </ZoomGestureWrapper>
    </div>
  );
};

const PdfThumbnail: FC<{
  document: PdfDocumentObject;
  engine: PdfEngine;
  page: PdfPageObject;
}> = ({ document, engine, page }) => {
  const [src, setSrc] = useState<string>();

  useEffect(() => {
    let active = true;
    let url: string | undefined;
    const width = page.rotation % 2 ? page.size.height : page.size.width;
    const task = engine.renderThumbnail(document, page, {
      scaleFactor: Math.min(1, 250 / Math.max(width, 1)),
    });
    void task.toPromise().then(
      (blob) => {
        if (!active) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      },
      () => undefined,
    );
    return () => {
      active = false;
      task.abort(CANCELLED_REASON);
      if (url) URL.revokeObjectURL(url);
    };
  }, [document, engine, page]);

  return src ? <img alt="" src={src} /> : null;
};

const PdfMinimap: FC<{
  document: PdfDocumentObject;
  documentId: string;
  engine: PdfEngine;
  locale: Props["locale"];
  pages: readonly PdfPageObject[];
}> = ({ document, documentId, engine, locale, pages }) => {
  const { provides: scroll, state } = useScroll(documentId);
  const items = useMemo(
    () =>
      pages.map((page) => ({
        aspectRatio:
          page.rotation % 2
            ? page.size.height / page.size.width
            : page.size.width / page.size.height,
        key: page.index,
      })),
    [pages],
  );
  return (
    <PageMinimap
      current={Math.max(1, state.currentPage || 1)}
      items={items}
      locale={locale}
      onSelect={(index) => scroll?.scrollToPage({ pageNumber: index + 1 })}
      renderPreview={(index) => (
        <PdfThumbnail document={document} engine={engine} page={pages[index]} />
      )}
    />
  );
};

const PdfLoadedDocument: FC<
  Pick<
    Props,
    | "annotations"
    | "emitSelection"
    | "initialFit"
    | "locale"
    | "onViewerStateChange"
    | "pageFlow"
    | "registerHandle"
    | "showMinimap"
  > & {
    document: PdfDocumentObject;
    documentId: string;
    engine: PdfEngine;
    onInitialZoom: (zoom: number) => void;
    pages: readonly PdfPageObject[];
    rootRef: RefObject<HTMLDivElement | null>;
  }
> = ({
  annotations = [],
  document,
  documentId,
  engine,
  emitSelection,
  initialFit,
  locale,
  onInitialZoom,
  onViewerStateChange,
  pageFlow = "continuous",
  pages,
  registerHandle,
  rootRef,
  showMinimap = false,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  return (
    <>
      <PdfSelectionBridge
        documentId={documentId}
        emitSelection={emitSelection}
        rootRef={rootRef}
      />
      <PdfToolbarBridge
        documentId={documentId}
        initialFit={initialFit}
        onViewerStateChange={onViewerStateChange}
        registerHandle={registerHandle}
      />
      <PdfInitialZoomBridge
        documentId={documentId}
        initialFit={initialFit}
        onInitialZoom={onInitialZoom}
      />
      {showMinimap && pageFlow === "continuous" && (
        <PdfMinimap
          document={document}
          documentId={documentId}
          engine={engine}
          locale={locale}
          pages={pages}
        />
      )}
      <div className={`${prefixCls}-pdf__stage`}>
        <Viewport
          className={`${prefixCls}-pdf__viewport`}
          data-page-flow={pageFlow}
          documentId={documentId}
        >
          <ZoomGestureWrapper
            className={`${prefixCls}-pdf__gesture`}
            documentId={documentId}
          >
            <Scroller
              className={`${prefixCls}-pdf__scroller`}
              documentId={documentId}
              renderPage={
                pageFlow === "page"
                  ? () => null
                  : ({ pageIndex }: PageLayout) => (
                      <PdfPageView
                        annotations={annotations}
                        documentId={documentId}
                        pageIndex={pageIndex}
                      />
                    )
              }
            />
          </ZoomGestureWrapper>
        </Viewport>
        {pageFlow === "page" && (
          <PdfSinglePage
            annotations={annotations}
            documentId={documentId}
            pages={pages}
          />
        )}
      </div>
    </>
  );
};

const PdfDocumentContent: FC<
  Pick<
    Props,
    | "annotations"
    | "emitSelection"
    | "fallbackToDownload"
    | "initialFit"
    | "locale"
    | "pageFlow"
    | "onViewerStateChange"
    | "registerHandle"
    | "reportError"
    | "showMinimap"
  > & {
    engine: PdfEngine;
    onInitialZoom: (zoom: number) => void;
    rootRef: RefObject<HTMLDivElement | null>;
  }
> = ({
  annotations,
  engine,
  emitSelection,
  fallbackToDownload,
  initialFit,
  locale,
  pageFlow,
  onInitialZoom,
  onViewerStateChange,
  registerHandle,
  reportError,
  showMinimap,
  rootRef,
}) => {
  return (
    <DocumentContext>
      {({ activeDocumentId, documentStates }) => {
        const documentState = documentStates.find(
          ({ id }) => id === activeDocumentId,
        );
        if (documentState?.status === "error") {
          return (
            <PdfDocumentError
              code={documentState.errorCode}
              fallbackToDownload={fallbackToDownload}
              message={documentState.error || "PDF document failed to open."}
              reportError={reportError}
            />
          );
        }
        if (
          !activeDocumentId ||
          documentState?.status !== "loaded" ||
          !documentState.document
        ) {
          return null;
        }
        return (
          <PdfLoadedDocument
            annotations={annotations}
            document={documentState.document}
            documentId={activeDocumentId}
            engine={engine}
            emitSelection={emitSelection}
            initialFit={initialFit}
            locale={locale}
            pageFlow={pageFlow}
            onInitialZoom={onInitialZoom}
            onViewerStateChange={onViewerStateChange}
            pages={documentState.document.pages}
            registerHandle={registerHandle}
            showMinimap={showMinimap}
            rootRef={rootRef}
          />
        );
      }}
    </DocumentContext>
  );
};

const PdfEngineStage: FC<
  Pick<
    Props,
    | "annotations"
    | "documentBackdrop"
    | "emitSelection"
    | "fallbackToDownload"
    | "initialFit"
    | "locale"
    | "pageFlow"
    | "onViewerStateChange"
    | "registerHandle"
    | "reportError"
    | "showMinimap"
  > & {
    buffer: PdfBuffer;
    onInitialZoom: (zoom: number) => void;
    pageGap: number;
    rootRef: RefObject<HTMLDivElement | null>;
  }
> = ({
  annotations,
  buffer,
  documentBackdrop,
  emitSelection,
  fallbackToDownload,
  initialFit,
  locale,
  pageFlow,
  onInitialZoom,
  onViewerStateChange,
  pageGap,
  registerHandle,
  reportError,
  showMinimap,
  rootRef,
}) => {
  const { engine, error, isLoading } = usePdfiumWorkerEngine();
  const viewportGap = showMinimap && pageFlow === "continuous" ? 0 : 10;
  const plugins = useMemo(
    () =>
      createPdfPluginRegistrations(
        initialFit,
        pageGap,
        viewportGap,
        documentBackdrop,
      ),
    [initialFit, pageGap, viewportGap, documentBackdrop],
  );
  const ensureDocumentOpen = useCallback(
    async (registry: PluginRegistry) => {
      const documents = registry
        .getPlugin<DocumentManagerPlugin>("document-manager")
        ?.provides();
      if (!documents || documents.getDocumentCount() > 0) return;
      try {
        const openTask = documents.openDocumentBuffer({
          autoActivate: true,
          buffer: buffer.bytes,
          documentId: DOCUMENT_ID,
          name: buffer.name,
        });
        const { task: documentTask } = await openTask.toPromise();

        let settled = false;
        const finish = (reason?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (reason !== undefined) {
            handlePdfFailure(reason, fallbackToDownload, reportError);
          }
        };
        const timeout = setTimeout(() => {
          documentTask.abort(CANCELLED_REASON);
          finish(
            new Error(
              `PDF worker did not open the document within ${WORKER_OPEN_TIMEOUT_MS}ms`,
            ),
          );
        }, WORKER_OPEN_TIMEOUT_MS);
        documentTask.wait(
          () => finish(),
          (reason) => finish(reason),
        );
      } catch (reason) {
        handlePdfFailure(reason, fallbackToDownload, reportError);
      }
    },
    [buffer, fallbackToDownload, reportError],
  );

  useEffect(() => {
    if (error) reportError(error);
  }, [error, reportError]);

  if (isLoading || !engine) {
    return null;
  }

  return (
    <EmbedPDF
      engine={engine}
      plugins={plugins}
      onInitialized={ensureDocumentOpen}
    >
      <PdfDocumentContent
        annotations={annotations}
        engine={engine}
        emitSelection={emitSelection}
        fallbackToDownload={fallbackToDownload}
        initialFit={initialFit}
        locale={locale}
        pageFlow={pageFlow}
        onInitialZoom={onInitialZoom}
        onViewerStateChange={onViewerStateChange}
        registerHandle={registerHandle}
        reportError={reportError}
        showMinimap={showMinimap}
        rootRef={rootRef}
      />
    </EmbedPDF>
  );
};

export const PdfViewer: FC<Props> = ({
  documentBackdrop = true,
  annotations,
  content,
  emitSelection,
  fallbackToDownload,
  fileName,
  onLoadingChange,
  initialFit,
  locale,
  pageFlow = "continuous",
  onViewerStateChange,
  registerHandle,
  reportError,
  showMinimap = false,
  theme,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const [buffer, setBuffer] = useState<PdfBuffer>();
  const [firstFrame, setFirstFrame] = useState(false);
  const handleFirstFrame = useCallback(() => setFirstFrame(true), []);
  useRendererLoading(onLoadingChange, !firstFrame);
  const rootRef = useRef<HTMLDivElement>(null);
  const handleInitialZoom = useCallback((zoom: number) => {
    setBuffer((current) => {
      if (!current || current.pageGapZoom || zoom <= 0) return current;
      return { ...current, pageGapZoom: zoom };
    });
  }, []);

  useEffect(() => {
    let active = true;
    void content
      .getArrayBuffer()
      .then((bytes) => {
        if (active) {
          setBuffer({
            bytes,
            name: fileName || "document.pdf",
          });
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (error instanceof DOMException && error.name === "AbortError")
          return;
        reportError(error);
      });
    return () => {
      active = false;
    };
  }, [content, fileName, reportError]);

  return (
    <PdfFirstFrameContext.Provider value={handleFirstFrame}>
      <div
        className={`${prefixCls}-pdf`}
        data-file-viewer-pdf
        data-page-flow={pageFlow}
        data-minimap={
          showMinimap && pageFlow === "continuous" ? "true" : undefined
        }
        data-document-backdrop={documentBackdrop}
        data-theme={theme}
        ref={rootRef}
        role="region"
        aria-label={fileName}
      >
        {buffer ? (
          <PdfEngineStage
            annotations={annotations}
            buffer={buffer}
            documentBackdrop={documentBackdrop}
            emitSelection={emitSelection}
            fallbackToDownload={fallbackToDownload}
            initialFit={initialFit}
            locale={locale}
            pageFlow={pageFlow}
            key={buffer.pageGapZoom ?? "pending"}
            onInitialZoom={handleInitialZoom}
            onViewerStateChange={onViewerStateChange}
            pageGap={getPdfLayoutPageGap(
              Number.parseFloat(
                getComputedStyle(rootRef.current!).getPropertyValue(
                  "--agentic-file-viewer-internal-page-gap",
                ),
              ) || 0,
              buffer.pageGapZoom ?? 1,
            )}
            registerHandle={registerHandle}
            reportError={reportError}
            showMinimap={showMinimap}
            rootRef={rootRef}
          />
        ) : null}
      </div>
    </PdfFirstFrameContext.Provider>
  );
};

export const createPdfViewerComponent = (
  {
    documentBackdrop = true,
    initialFit,
    pageFlow,
    showMinimap,
  }: Pick<Props, "documentBackdrop"> &
    Required<Pick<Props, "initialFit" | "pageFlow" | "showMinimap">>,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps> => {
  const ConfiguredPdfViewer: FC<ContentRendererProps> = (props) => (
    <PdfViewer
      {...props}
      documentBackdrop={documentBackdrop}
      emitSelection={emitSelection}
      initialFit={initialFit}
      pageFlow={pageFlow}
      showMinimap={showMinimap}
    />
  );
  ConfiguredPdfViewer.displayName = "ConfiguredPdfViewer";
  return ConfiguredPdfViewer;
};

export default PdfViewer;
