/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FC,
} from "react";
import { useConfig } from "../../../config-provider";
import type {
  ContentRendererProps,
  FileViewerSelection,
  ViewerHandle,
  ViewerSearchState,
} from "../../core/types";
import { CodeText, type CodeDecoration } from "../../shared/CodeText";
import { createRangeFromOffsets } from "../../shared/domText";
import {
  getAnnotationFillColor,
  resolveAnnotationTheme,
} from "../../shared/annotationTheme";
import {
  supportsDOMHighlights,
  useDOMAnnotations,
} from "../../shared/useDomInteraction";
import {
  containsSourceAnchor,
  resolveDiffAnchor,
  indexCodeSlices,
  codeSliceRanges,
  resolveDiffAnnotationRanges,
} from "./anchors";
import {
  DiffFileNavigation,
  entryLabel,
  entryStatusLabel,
} from "./DiffFileNavigation";
import { DiffCopyPathButton } from "./DiffCopyPathButton";
import { DiffMetadataNotice } from "./DiffMetadataNotice";
import { DiffRows } from "./DiffRows";
import { DIFF_LIMITS } from "./limits.config";
import { createDiffT } from "./messages";
import {
  displayCodeText,
  entryLines,
  sourceLinesInSpan,
  type DiffEntry,
  type DiffHunk,
  type DiffLine,
  type EntryPresentation,
  type PreparedDiffDocument,
  type SourceSpan,
} from "./model";
import { entryPresentationKey, prepareEntryPresentation } from "./prepare";
import { searchDiff, type DiffSearchMatch } from "./search";
import type { DiffAdapterOptions, DiffViewMode } from "./types";
import { useDiffSelection } from "./use-diff-selection";

interface Props extends ContentRendererProps<PreparedDiffDocument> {
  options: DiffAdapterOptions;
  emitSelection?: (selection: FileViewerSelection | null) => void;
}
interface Navigation {
  document: PreparedDiffDocument;
  entryId?: string;
  offset: number;
}

const paginateHunks = (entry?: DiffEntry) => {
  const pages: DiffHunk[][] = [];
  let page: DiffHunk[] = [];
  let count = 0;
  for (const hunk of entry?.hunks ?? []) {
    const cost =
      hunk.lines.length +
      hunk.lines.filter((line) => line.noNewlineAtEnd).length +
      2;
    if (page.length && count + cost > DIFF_LIMITS.initialRows) {
      pages.push(page);
      page = [];
      count = 0;
    }
    page.push(hunk);
    count += cost;
  }
  if (page.length) pages.push(page);
  return pages;
};

export const DiffViewer: FC<Props> = ({
  prepared,
  annotations = [],
  options,
  emitSelection,
  locale,
  theme,
  fileName,
  viewMode,
  registerHandle,
  onViewerStateChange,
  reportError,
}) => {
  if (!prepared) throw new Error("Diff renderer requires prepared content");
  const document = prepared;
  const config = useConfig();
  const prefix = `${config.getPrefixCls("file-viewer")}-diff`;
  const t = useMemo(() => createDiffT(locale), [locale]);
  const mode: DiffViewMode = viewMode === "split" ? "split" : "unified";
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [navigation, setNavigation] = useState<Navigation>({
    document,
    entryId: document.entries[0]?.id,
    offset: 0,
  });
  const currentNavigation =
    navigation.document === document
      ? navigation
      : { document, entryId: document.entries[0]?.id, offset: 0 };
  const entry =
    document.entries.find((item) => item.id === currentNavigation.entryId) ??
    document.entries[0];
  const pages = useMemo(() => paginateHunks(entry), [entry]);
  const pageIndex = Math.max(
    0,
    pages.findIndex((page) =>
      page.some(
        (hunk) =>
          hunk.sourceSpan.start <= currentNavigation.offset &&
          currentNavigation.offset < hunk.sourceSpan.end,
      ),
    ),
  );
  const hunks = pages[pageIndex] ?? [];
  const largeHunk =
    hunks.length === 1 &&
    hunks[0].lines.length +
      hunks[0].lines.filter((line) => line.noNewlineAtEnd).length +
      2 >
      DIFF_LIMITS.initialRows
      ? hunks[0]
      : undefined;
  const rawSpan = useMemo<SourceSpan | undefined>(
    () =>
      largeHunk?.sourceSpan ??
      (entry && ["source-only", "binary", "combined"].includes(entry.kind)
        ? entry.sourceSpan
        : undefined),
    [largeHunk, entry],
  );
  const rawLines = useMemo(
    () => (rawSpan ? sourceLinesInSpan(document, rawSpan) : []),
    [document, rawSpan],
  );
  const rawIndex = Math.max(
    0,
    rawLines.findIndex(
      (line) =>
        line.start <= currentNavigation.offset &&
        currentNavigation.offset < line.fullEnd,
    ),
  );
  const rawPage = Math.floor(rawIndex / DIFF_LIMITS.initialRows);
  const shownRaw = rawLines.slice(
    rawPage * DIFF_LIMITS.initialRows,
    (rawPage + 1) * DIFF_LIMITS.initialRows,
  );
  const visibleRawSpan = rawSpan
    ? {
        start: shownRaw[0]?.start ?? rawSpan.start,
        end: shownRaw.at(-1)?.fullEnd ?? rawSpan.end,
      }
    : undefined;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [rendered, setRendered] = useState<{
    document: PreparedDiffDocument;
    entryId: string;
    presentation: EntryPresentation;
  }>();
  const presentation = entry
    ? rendered?.document === document && rendered.entryId === entry.id
      ? rendered.presentation
      : document.presentations.get(entryPresentationKey(entry, options))
    : undefined;
  const selection = useDiffSelection({
    document,
    entry,
    viewMode: mode,
    rootRef,
    emitSelection,
    contentVersion: `${pageIndex}:${rawPage}:${[...collapsed].join(",")}`,
  });
  const [query, setQuery] = useState("");
  const [currentIndex, setCurrentIndex] = useState(0);
  const search = useMemo(() => searchDiff(document, query), [document, query]);
  const currentMatch = search.matches[currentIndex] ?? search.matches[0];
  const rememberedOffset = useRef(0);
  const pendingOffset = useRef<number | null>(null);
  const restoringScroll = useRef(false);
  const restoreFrame = useRef<number | undefined>(undefined);
  const scrollFrame = useRef<number | undefined>(undefined);
  const [annotationTheme, setAnnotationTheme] = useState(() => ({
    theme,
    ...resolveAnnotationTheme(),
  }));
  const [nativeHighlights, setNativeHighlights] = useState(false);

  const goTo = useCallback(
    (offset: number) => {
      const target =
        document.entries.find(
          (item) =>
            item.sourceSpan.start <= offset && offset < item.sourceSpan.end,
        ) ??
        document.entries.find((item) => item.sourceSpan.start >= offset) ??
        document.entries.at(-1);
      restoringScroll.current = true;
      pendingOffset.current = offset;
      rememberedOffset.current = offset;
      setNavigation({ document, entryId: target?.id, offset });
    },
    [document],
  );

  useEffect(() => {
    setAnnotationTheme({ theme, ...resolveAnnotationTheme(rootRef.current) });
  }, [theme]);
  useEffect(() => {
    setNativeHighlights(supportsDOMHighlights(rootRef.current));
  }, []);

  const resolveAnnotationRange = useCallback(
    (root: HTMLElement, annotation: (typeof annotations)[number]) =>
      resolveDiffAnnotationRanges(document, root, annotation),
    [document],
  );
  useDOMAnnotations({
    rootRef,
    annotations,
    resolveRange: resolveAnnotationRange,
    rootVersion: theme === "dark" ? 1 : 0,
  });
  const resolvedAnnotations = useMemo(
    () =>
      annotations.flatMap((annotation) => {
        const resolved = resolveDiffAnchor(document, annotation.anchor);
        return resolved
          ? [
              {
                annotation,
                resolved,
                slices:
                  resolved.kind === "code"
                    ? indexCodeSlices(resolved.slices)
                    : undefined,
                fill: getAnnotationFillColor(annotation.color, annotationTheme),
              },
            ]
          : [];
      }),
    [annotations, document, annotationTheme],
  );

  useEffect(() => {
    if (!entry || entry.kind !== "text") return;
    const controller = new AbortController();
    void prepareEntryPresentation(document, entry, options, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted)
          setRendered({ document, entryId: entry.id, presentation: value });
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) reportError(cause);
      });
    return () => controller.abort();
  }, [document, entry, options, reportError]);

  const restored = useRef<
    { document: PreparedDiffDocument; mode: DiffViewMode } | undefined
  >(undefined);
  useEffect(() => {
    const previous = restored.current;
    if (previous?.document === document && previous.mode === mode) return;
    goTo(navigation.document === document ? rememberedOffset.current : 0);
    restored.current = { document, mode };
    // 单双栏使用同一批逻辑命中，只有更换文档时才重置游标。
    if (!previous || previous.document !== document) setCurrentIndex(0);
  }, [document, mode, goTo, navigation.document]);

  const lineById = useMemo(
    () =>
      new Map(
        document.entries
          .flatMap((item) => entryLines(item))
          .map((line) => [line.id, line]),
      ),
    [document],
  );
  const matchOffset = useCallback(
    (match: DiffSearchMatch) => {
      if (match.sourceStart !== undefined)
        return match.sourceStart + match.start;
      const line = lineById.get(match.lineId ?? "");
      return line ? line.patchSpan.start + match.start : 0;
    },
    [lineById],
  );

  const codeMatches = useMemo(() => {
    const result = new Map<string, DiffSearchMatch[]>();
    for (const match of search.matches)
      if (match.lineId) {
        const items = result.get(match.lineId) ?? [];
        items.push(match);
        result.set(match.lineId, items);
      }
    return result;
  }, [search.matches]);
  const sourceMatches = useMemo(() => {
    const result = new Map<
      number,
      { match: DiffSearchMatch; start: number; end: number }[]
    >();
    for (const match of search.matches) {
      const offset = matchOffset(match);
      let low = 0;
      let high = document.sourceLines.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (document.sourceLines[middle].start <= offset) low = middle + 1;
        else high = middle;
      }
      const line = document.sourceLines[low - 1];
      if (!line) continue;
      const items = result.get(line.start) ?? [];
      items.push({
        match,
        start: offset - line.start,
        end: offset - line.start + match.end - match.start,
      });
      result.set(line.start, items);
    }
    return result;
  }, [search.matches, matchOffset, document]);

  useEffect(() => {
    if (!currentMatch) return;
    const target = document.entries.find(
      (item) => item.id === currentMatch.entryId,
    );
    const hunk = target?.hunks.find((item) =>
      item.lines.some((line) => line.id === currentMatch.lineId),
    );
    if (hunk)
      setCollapsed((previous) => {
        if (!previous.has(hunk.id)) return previous;
        const next = new Set(previous);
        next.delete(hunk.id);
        return next;
      });
    goTo(matchOffset(currentMatch));
  }, [currentMatch, document, goTo, matchOffset]);

  const searchState = useMemo<ViewerSearchState>(
    () => ({
      current: search.matches.length
        ? Math.min(currentIndex, search.matches.length - 1) + 1
        : 0,
      total: search.matches.length,
      partial: search.partial,
      status: query ? "ready" : "idle",
    }),
    [currentIndex, search.matches.length, search.partial, query],
  );
  useEffect(() => {
    onViewerStateChange({ search: searchState });
  }, [onViewerStateChange, searchState]);
  useEffect(() => {
    const handle: ViewerHandle = {
      search: {
        clear: () => {
          setQuery("");
          setCurrentIndex(0);
        },
        getState: () => searchState,
        next: () =>
          setCurrentIndex((index) =>
            search.matches.length ? (index + 1) % search.matches.length : 0,
          ),
        prev: () =>
          setCurrentIndex((index) =>
            search.matches.length
              ? (index - 1 + search.matches.length) % search.matches.length
              : 0,
          ),
        query: (value) => {
          setQuery(value);
          setCurrentIndex(0);
        },
      },
    };
    registerHandle(handle);
    return () => registerHandle(null);
  }, [registerHandle, search.matches.length, searchState]);

  const rawStartForCell = useCallback(
    (cell: HTMLElement) =>
      cell.dataset.sourceStart !== undefined
        ? Number(cell.dataset.sourceStart)
        : lineById.get(cell.dataset.lineId ?? "")?.patchSpan.start,
    [lineById],
  );
  useEffect(() => {
    if (
      navigation.document !== document ||
      rootRef.current?.dataset.viewMode !== mode ||
      pendingOffset.current === null ||
      (!rawSpan && entry?.kind === "text" && !presentation)
    )
      return;
    const frame = requestAnimationFrame(() => {
      const offset = pendingOffset.current;
      if (offset === null) return;
      const cells = Array.from(
        rootRef.current?.querySelectorAll<HTMLElement>("[data-diff-text]") ??
          [],
      );
      const cell =
        cells.find((item) => {
          const start = rawStartForCell(item);
          return (
            start !== undefined &&
            start <= offset &&
            offset <= start + (item.textContent?.length ?? 0)
          );
        }) ?? cells.find((item) => (rawStartForCell(item) ?? -1) >= offset);
      pendingOffset.current = null;
      const viewport = scrollRef.current;
      if (cell && viewport) {
        const bounds = viewport.getBoundingClientRect();
        const row = cell.getBoundingClientRect();
        viewport.scrollTop +=
          row.top - bounds.top - (viewport.clientHeight - row.height) / 2;
        // 只滚动预览自身；长行按字符定位，避免滚动整个宿主页面或把行首挤出视口。
        const horizontal =
          cell.closest<HTMLElement>("[data-diff-column]") ?? viewport;
        const start = rawStartForCell(cell) ?? offset;
        const length = cell.textContent?.length ?? 0;
        const column = Math.max(0, Math.min(length, offset - start));
        const range = createRangeFromOffsets(
          cell,
          column,
          Math.min(length, column + 1),
        );
        const target = range?.getBoundingClientRect?.() ?? row;
        const area = horizontal.getBoundingClientRect();
        let gutter = 0;
        for (const sibling of Array.from(cell.parentElement?.children ?? [])) {
          if (sibling === cell) break;
          gutter += sibling.getBoundingClientRect().width;
        }
        const left = area.left + gutter;
        if (target.left < left || target.right > area.right)
          horizontal.scrollLeft +=
            target.left - left - (horizontal.clientWidth - gutter) / 2;
      }
      restoreFrame.current = requestAnimationFrame(() => {
        restoringScroll.current = false;
        restoreFrame.current = undefined;
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      if (restoreFrame.current !== undefined)
        cancelAnimationFrame(restoreFrame.current);
    };
  }, [
    navigation,
    document,
    presentation,
    mode,
    rawSpan,
    rawStartForCell,
    entry,
  ]);
  useEffect(
    () => () => {
      if (scrollFrame.current !== undefined)
        cancelAnimationFrame(scrollFrame.current);
    },
    [],
  );

  const rememberScroll = () => {
    // 自动恢复时保持语义位置，不能用视口上方恰好露出的前一个文件覆盖它。
    if (restoringScroll.current || scrollFrame.current !== undefined) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = undefined;
      const viewport = scrollRef.current;
      if (!viewport) return;
      const bounds = viewport.getBoundingClientRect();
      const header = viewport.querySelector<HTMLElement>(
        "[data-diff-file-header]",
      );
      const top = Math.max(
        bounds.top,
        header?.getBoundingClientRect().bottom ?? bounds.top,
      );
      let cell: HTMLElement | undefined;
      let firstTop = Number.POSITIVE_INFINITY;
      // 双栏的 DOM 按列排列，阅读位置必须来自共同视口中最上方的可见行。
      for (const candidate of Array.from(
        viewport.querySelectorAll<HTMLElement>("[data-diff-text]"),
      )) {
        const box = candidate.getBoundingClientRect();
        if (
          box.height > 0 &&
          box.bottom > top &&
          box.top < bounds.bottom &&
          box.top < firstTop
        ) {
          cell = candidate;
          firstTop = box.top;
        }
      }
      if (cell)
        rememberedOffset.current =
          rawStartForCell(cell) ?? rememberedOffset.current;
    });
  };

  const searchDecoration = useCallback(
    (
      match: DiffSearchMatch,
      start = match.start,
      end = match.end,
    ): CodeDecoration => ({
      start,
      end,
      className: `${prefix}__hit${match.id === currentMatch?.id ? " is-current" : ""}`,
      style: {
        backgroundColor:
          match.id === currentMatch?.id
            ? "var(--agentic-file-viewer-search-current-color, rgb(var(--warning-6)))"
            : "var(--agentic-file-viewer-search-hit-color, var(--color-border-3))",
      },
    }),
    [prefix, currentMatch],
  );
  const codeDecorations = useCallback(
    (line: DiffLine, side: "old" | "new" | "both"): CodeDecoration[] => {
      const ranges: CodeDecoration[] = (
        presentation?.edits.get(line.id) ?? []
      ).map((range) => ({ ...range, className: `${prefix}__edit` }));
      if (!nativeHighlights)
        for (const item of resolvedAnnotations) {
          if (item.resolved.kind !== "code") continue;
          for (const slice of codeSliceRanges(
            item.slices?.get(line.id) ?? [],
            side,
          ))
            ranges.push({
              start: slice.start,
              end: slice.end,
              className: `${prefix}__annotation`,
              style: { backgroundColor: item.fill },
            });
        }
      for (const match of codeMatches.get(line.id) ?? [])
        if (side === "both" || match.side === side)
          ranges.push(searchDecoration(match));
      return ranges;
    },
    [
      presentation,
      prefix,
      nativeHighlights,
      resolvedAnnotations,
      codeMatches,
      searchDecoration,
    ],
  );
  const emptyAnnotation = useCallback(
    (
      line: DiffLine,
      side: "old" | "new" | "both",
    ): CSSProperties | undefined => {
      if (line.text.length) return undefined;
      const item = resolvedAnnotations.find((value) => {
        if (
          value.resolved.kind !== "code" ||
          value.resolved.entry.id !== entry?.id ||
          value.resolved.anchor.kind !== "lines" ||
          (side !== "both" && value.resolved.anchor.side !== side)
        )
          return false;
        const number =
          value.resolved.anchor.side === "old" ? line.oldLine : line.newLine;
        return (
          number !== undefined &&
          number >= value.resolved.anchor.startLine &&
          number <= value.resolved.anchor.endLine
        );
      });
      return item ? { backgroundColor: item.fill } : undefined;
    },
    [resolvedAnnotations, entry],
  );

  const changeOffset = (offset: number) => {
    selection.clear();
    goTo(offset);
  };
  const sourcePanel =
    rawSpan && visibleRawSpan ? (
      <>
        {largeHunk && (
          <div role="note" className={`${prefix}__notice`}>
            {t("large")}
          </div>
        )}
        <div
          data-diff-source-root
          data-source-start={visibleRawSpan.start}
          data-source-end={visibleRawSpan.end}
          className={`${prefix}__source`}
          role="group"
          aria-label={t("raw")}
        >
          {shownRaw.map((line) => {
            const decorations: CodeDecoration[] = [];
            if (!nativeHighlights)
              for (const item of resolvedAnnotations) {
                if (
                  item.resolved.kind !== "source" ||
                  !containsSourceAnchor(visibleRawSpan, item.resolved.anchor)
                )
                  continue;
                const start = Math.max(
                  0,
                  item.resolved.anchor.start - line.start,
                );
                const end = Math.min(
                  line.text.length,
                  item.resolved.anchor.end - line.start,
                );
                if (start < end)
                  decorations.push({
                    start,
                    end,
                    className: `${prefix}__annotation`,
                    style: { backgroundColor: item.fill },
                  });
              }
            for (const item of sourceMatches.get(line.start) ?? [])
              decorations.push(
                searchDecoration(item.match, item.start, item.end),
              );
            return (
              <div className={`${prefix}__line`} key={line.start}>
                <span className={`${prefix}__gutter`} aria-hidden="true">
                  {line.number}
                </span>
                <span
                  className={`${prefix}__text`}
                  data-diff-text
                  data-source-start={line.start}
                >
                  <CodeText
                    text={displayCodeText(line.text)}
                    decorations={decorations}
                  />
                </span>
              </div>
            );
          })}
        </div>
        {rawLines.length > DIFF_LIMITS.initialRows && (
          <div className={`${prefix}__paging`}>
            <button
              type="button"
              disabled={rawPage === 0}
              onClick={() =>
                changeOffset(
                  rawLines[(rawPage - 1) * DIFF_LIMITS.initialRows].start,
                )
              }
            >
              {t("previous")}
            </button>
            <span>
              {rawPage + 1}/
              {Math.ceil(rawLines.length / DIFF_LIMITS.initialRows)}
            </span>
            <button
              type="button"
              disabled={
                (rawPage + 1) * DIFF_LIMITS.initialRows >= rawLines.length
              }
              onClick={() =>
                changeOffset(
                  rawLines[(rawPage + 1) * DIFF_LIMITS.initialRows].start,
                )
              }
            >
              {t("more")}
            </button>
          </div>
        )}
      </>
    ) : null;

  const body = useMemo(
    () =>
      entry?.kind === "text" && !rawSpan && presentation ? (
        <DiffRows
          prefix={prefix}
          entry={entry}
          presentation={presentation}
          split={mode === "split"}
          hunks={hunks}
          collapsed={collapsed}
          onToggle={(hunk) => {
            selection.clear();
            setCollapsed((previous) => {
              const next = new Set(previous);
              if (next.has(hunk.id)) next.delete(hunk.id);
              else next.add(hunk.id);
              return next;
            });
          }}
          t={t}
          selection={selection}
          decorations={codeDecorations}
          emptyAnnotation={emptyAnnotation}
        />
      ) : null,
    [
      entry,
      presentation,
      rawSpan,
      prefix,
      mode,
      hunks,
      collapsed,
      t,
      selection,
      emptyAnnotation,
      codeDecorations,
    ],
  );

  const totals = document.entries.reduce(
    (value, item) => ({
      added: value.added + (item.additions ?? 0),
      removed: value.removed + (item.deletions ?? 0),
    }),
    { added: 0, removed: 0 },
  );
  return (
    <div
      className={prefix}
      data-file-viewer-diff
      data-view-mode={mode}
      data-revision={document.revision}
      data-theme={theme}
      ref={rootRef}
      role="region"
      aria-label={fileName}
    >
      <div className={`${prefix}__summary`}>
        {t("summary")}: <span className="is-added">+{totals.added}</span>{" "}
        <span className="is-deleted">−{totals.removed}</span>
      </div>
      <div className={`${prefix}__layout`}>
        <DiffFileNavigation
          document={document}
          active={entry}
          prefix={prefix}
          t={t}
          onSelect={(item) => changeOffset(item.sourceSpan.start)}
        />
        <div
          className={`${prefix}__scroll`}
          ref={scrollRef}
          onScroll={rememberScroll}
        >
          {!document.rawText && (
            <div className={`${prefix}__notice`}>{t("empty")}</div>
          )}
          {entry && (
            <>
              <div className={`${prefix}__file-header`} data-diff-file-header>
                <span>{displayCodeText(entryLabel(entry, t))}</span>
                <span>{entryStatusLabel(entry, t)}</span>
                {entry.kind !== "metadata" && entry.additions !== undefined && (
                  <span className={`${prefix}__counts`}>
                    <span className="is-added">+{entry.additions}</span>{" "}
                    <span className="is-deleted">−{entry.deletions}</span>
                  </span>
                )}
                {entry.kind !== "metadata" && entry.oldMode && (
                  <code>
                    {entry.oldMode} → {entry.newMode ?? "—"}
                  </code>
                )}
                {(entry.newPath ?? entry.oldPath) && (
                  <DiffCopyPathButton
                    key={`${document.revision}:${entry.id}`}
                    path={entry.newPath ?? entry.oldPath ?? ""}
                    prefix={prefix}
                    t={t}
                  />
                )}
              </div>
              {entry.diagnostic && (
                <div className={`${prefix}__notice`} role="note">
                  {t(entry.diagnostic)}
                </div>
              )}
              {presentation?.skipped && (
                <div className={`${prefix}__notice`} role="note">
                  {t("skipped")}
                </div>
              )}
            </>
          )}
          {entry?.kind === "metadata" && (
            <DiffMetadataNotice entry={entry} prefix={prefix} t={t} />
          )}
          {sourcePanel}
          {!rawSpan && entry?.kind === "text" && !presentation && (
            <div className={`${prefix}__notice`} role="status">
              {t("loading")}
            </div>
          )}
          {body}
          {pages.length > 1 && (
            <div className={`${prefix}__paging`}>
              <button
                type="button"
                disabled={pageIndex === 0}
                onClick={() =>
                  changeOffset(pages[pageIndex - 1][0].sourceSpan.start)
                }
              >
                {t("previous")}
              </button>
              <span>
                {pageIndex + 1}/{pages.length}
              </span>
              <button
                type="button"
                disabled={pageIndex === pages.length - 1}
                onClick={() =>
                  changeOffset(pages[pageIndex + 1][0].sourceSpan.start)
                }
              >
                {t("more")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export const createDiffViewerComponent = (
  options: DiffAdapterOptions,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps<PreparedDiffDocument>> => {
  const DiffViewerWithOptions: FC<
    ContentRendererProps<PreparedDiffDocument>
  > = (props) => (
    <DiffViewer {...props} options={options} emitSelection={emitSelection} />
  );
  return DiffViewerWithOptions;
};
