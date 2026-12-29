/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  FileViewerAnnotation,
  FileViewerSelection,
  ViewerHandle,
  ViewerSearchState,
} from "../core/types";
import {
  getAnnotationFillColor,
  resolveAnnotationTheme,
} from "./annotationTheme";
import {
  buildDOMTextIndex,
  createDOMAnchor,
  createRangeFromOffsets,
  getRangeOffsets,
  getRangeRects,
  getSourceRangeOffsets,
  getTextPosition,
} from "./domText";

interface HighlightRegistry {
  delete: (name: string) => void;
  set: (name: string, highlight: unknown) => void;
}

interface HighlightWindow extends Window {
  CSS: typeof CSS & { highlights?: HighlightRegistry };
  Highlight?: new (...ranges: Range[]) => unknown;
}

export const supportsDOMHighlights = (root?: HTMLElement | null) => {
  const win = root?.ownerDocument.defaultView as HighlightWindow | null;
  return Boolean(win?.CSS?.highlights && win.Highlight);
};

interface AnnotationOptions {
  annotations: readonly FileViewerAnnotation[];
  resolveRange: (
    root: HTMLElement,
    annotation: FileViewerAnnotation,
  ) => Range | readonly Range[] | null;
  rootRef: RefObject<HTMLElement | null>;
  rootVersion?: number;
}

let highlightInstance = 0;

export const useDOMAnnotations = ({
  annotations,
  resolveRange,
  rootRef,
  rootVersion = 0,
}: AnnotationOptions) => {
  const instanceRef = useRef<string | null>(null);
  instanceRef.current ??= `agentic-file-viewer-annotation-${++highlightInstance}`;

  useEffect(() => {
    void rootVersion;
    const root = rootRef.current;
    const win = root?.ownerDocument.defaultView as HighlightWindow | null;
    const registry = win?.CSS?.highlights;
    const Highlight = win?.Highlight;
    if (!root || !registry || !Highlight || annotations.length === 0) return;

    const style = root.ownerDocument.createElement("style");
    const annotationTheme = resolveAnnotationTheme(root);
    style.dataset.annotationOverlay = "true";
    root.ownerDocument.head.append(style);
    const names: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const draw = () => {
      names.forEach((name) => registry.delete(name));
      names.length = 0;
      const rules: string[] = [];
      annotations.forEach((annotation, index) => {
        const resolved = resolveRange(root, annotation);
        if (!resolved) return;
        const ranges = "startContainer" in resolved ? [resolved] : resolved;
        if (ranges.length === 0) return;
        const name = `${instanceRef.current}-${index}`;
        registry.set(name, new Highlight(...ranges));
        names.push(name);
        rules.push(
          `::highlight(${name}) { background: ${getAnnotationFillColor(annotation.color, annotationTheme)}; color: inherit; }`,
        );
      });
      style.textContent = rules.join("\n");
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(draw, 16);
    };

    draw();
    const observer = new MutationObserver(schedule);
    observer.observe(root, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
      names.forEach((name) => registry.delete(name));
      style.remove();
    };
  }, [annotations, resolveRange, rootRef, rootVersion]);
};

interface SelectionOptions {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  fileType: string;
  mode: "preview" | "source";
  rootRef: RefObject<HTMLElement | null>;
  rootVersion?: number;
  sourceText?: string;
}

const getPreviewBlock = (root: HTMLElement, range: Range) => {
  const node =
    range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  const block = node?.closest(
    "p,li,blockquote,pre,code,h1,h2,h3,h4,h5,h6,td,th",
  );
  return block && root.contains(block)
    ? {
        tagName: block.tagName.toLowerCase(),
        text: block.textContent ?? "",
      }
    : undefined;
};

export const useDOMSelection = ({
  emitSelection,
  fileType,
  mode,
  rootRef,
  rootVersion = 0,
  sourceText,
}: SelectionOptions) => {
  useEffect(() => {
    void rootVersion;
    const root = rootRef.current;
    if (!root || !emitSelection) return;
    const document = root.ownerDocument;
    const handleSelection = () => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        emitSelection(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) {
        emitSelection(null);
        return;
      }
      const rects = getRangeRects(range);
      if (mode === "source") {
        const offsets =
          getSourceRangeOffsets(root, range) ?? getRangeOffsets(root, range);
        if (!offsets) return;
        const text = sourceText ?? buildDOMTextIndex(root).text;
        emitSelection({
          anchor: { rects },
          fileType,
          payload: {
            end: getTextPosition(text, offsets.end),
            start: getTextPosition(text, offsets.start),
            text: text.slice(offsets.start, offsets.end),
            type: "source",
          },
          viewMode: "source",
        });
        return;
      }

      const anchor = createDOMAnchor(root, range);
      if (!anchor) return;
      emitSelection({
        anchor: { rects },
        fileType,
        payload: {
          anchor,
          block: getPreviewBlock(root, range),
          text: selection.toString(),
          type: "preview",
        },
        viewMode: "preview",
      });
    };

    document.addEventListener("selectionchange", handleSelection);
    return () => {
      document.removeEventListener("selectionchange", handleSelection);
    };
  }, [emitSelection, fileType, mode, rootRef, rootVersion, sourceText]);
};

interface SearchOptions {
  onViewerStateChange: (state: { search: ViewerSearchState }) => void;
  partial: boolean;
  registerHandle: (handle: ViewerHandle | null) => void;
  rootRef: RefObject<HTMLElement | null>;
  rootVersion?: number;
  scrollContainerRef?: RefObject<HTMLElement | null>;
}

export const useDOMSearch = ({
  onViewerStateChange,
  partial,
  registerHandle,
  rootRef,
  rootVersion = 0,
  scrollContainerRef,
}: SearchOptions) => {
  const [query, setQuery] = useState("");
  const [currentIndex, setCurrentIndex] = useState(0);
  const [matches, setMatches] = useState<Array<{ end: number; start: number }>>(
    [],
  );
  const instanceRef = useRef<string | null>(null);
  instanceRef.current ??= `agentic-file-viewer-search-${++highlightInstance}`;
  const queryRef = useRef(query);
  queryRef.current = query;
  const rebuildMatches = useCallback(
    (nextQuery = queryRef.current) => {
      const root = rootRef.current;
      if (!root || !nextQuery) {
        setMatches([]);
        return;
      }
      const haystack = buildDOMTextIndex(root).text.toLowerCase();
      const needle = nextQuery.toLowerCase();
      const result: Array<{ end: number; start: number }> = [];
      let offset = 0;
      while (offset <= haystack.length) {
        const start = haystack.indexOf(needle, offset);
        if (start < 0) break;
        result.push({ end: start + needle.length, start });
        offset = start + Math.max(needle.length, 1);
      }
      setMatches(result);
    },
    [rootRef],
  );
  const searchState = useMemo<ViewerSearchState>(
    () => ({
      current: matches.length > 0 ? currentIndex + 1 : 0,
      partial,
      status: query ? "ready" : "idle",
      total: matches.length,
    }),
    [currentIndex, matches.length, partial, query],
  );

  useEffect(() => {
    void rootVersion;
    const root = rootRef.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => rebuildMatches(), 32);
    });
    observer.observe(root, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    rebuildMatches();
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [rebuildMatches, rootRef, rootVersion]);

  useEffect(() => {
    if (currentIndex >= matches.length) setCurrentIndex(0);
  }, [currentIndex, matches.length]);

  useEffect(() => {
    onViewerStateChange({ search: searchState });
  }, [onViewerStateChange, searchState]);

  useEffect(() => {
    const handle: ViewerHandle = {
      search: {
        clear: () => {
          setQuery("");
          setCurrentIndex(0);
          setMatches([]);
        },
        getState: () => searchState,
        next: () =>
          setCurrentIndex((value) =>
            matches.length > 0 ? (value + 1) % matches.length : 0,
          ),
        prev: () =>
          setCurrentIndex((value) =>
            matches.length > 0
              ? (value - 1 + matches.length) % matches.length
              : 0,
          ),
        query: (value) => {
          setQuery(value);
          setCurrentIndex(0);
          rebuildMatches(value);
        },
      },
    };
    registerHandle(handle);
    return () => registerHandle(null);
  }, [matches.length, rebuildMatches, registerHandle, searchState]);

  useEffect(() => {
    const root = rootRef.current;
    const win = root?.ownerDocument.defaultView as HighlightWindow | null;
    const registry = win?.CSS?.highlights;
    const Highlight = win?.Highlight;
    if (!root || !registry || !Highlight) return;
    const allName = `${instanceRef.current}-all`;
    const currentName = `${instanceRef.current}-current`;
    const ranges = matches
      .map(({ end, start }) => createRangeFromOffsets(root, start, end))
      .filter((range): range is Range => range !== null);
    registry.set(allName, new Highlight(...ranges));
    const current = ranges[currentIndex];
    if (current) {
      registry.set(currentName, new Highlight(current));
    }
    const style = root.ownerDocument.createElement("style");
    style.dataset.searchOverlay = "true";
    style.textContent = [
      `::highlight(${allName}) { background: var(--agentic-file-viewer-search-hit-color, rgb(var(--warning-2))); color: inherit; }`,
      `::highlight(${currentName}) { background: var(--agentic-file-viewer-search-current-color, rgb(var(--warning-4))); color: inherit; text-decoration: underline 2px var(--agentic-file-viewer-search-current-border-color, rgb(var(--warning-6))); }`,
    ].join("\n");
    root.ownerDocument.head.append(style);
    return () => {
      registry.delete(allName);
      registry.delete(currentName);
      style.remove();
    };
  }, [currentIndex, matches, rootRef]);

  const currentMatch = matches[currentIndex];
  const currentMatchStart = currentMatch?.start;
  const currentMatchEnd = currentMatch?.end;
  useEffect(() => {
    const root = rootRef.current;
    const scrollContainer = scrollContainerRef?.current;
    if (
      !root ||
      !scrollContainer ||
      currentMatchStart === undefined ||
      currentMatchEnd === undefined
    ) {
      return;
    }
    const range = createRangeFromOffsets(
      root,
      currentMatchStart,
      currentMatchEnd,
    );
    if (!range) return;

    const targetRect = range.getBoundingClientRect();
    const containerRect = scrollContainer.getBoundingClientRect();
    const targetTop =
      scrollContainer.scrollTop +
      targetRect.top -
      containerRect.top -
      (scrollContainer.clientHeight - targetRect.height) / 2;
    scrollContainer.scrollTop = Math.max(0, targetTop);
  }, [currentMatchEnd, currentMatchStart, rootRef, scrollContainerRef]);
};
