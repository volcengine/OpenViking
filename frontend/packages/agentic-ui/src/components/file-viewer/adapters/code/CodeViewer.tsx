/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { CodeText } from "../../shared/CodeText";
import { highlightCode, type TokenSegment } from "../../shared/code-tokens";
import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import {
  type FC,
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
  TextAnchor,
  ViewerHandle,
  ViewerSearchState,
} from "../../core/types";
import {
  createSourceRangeFromOffsets,
  createT,
  useDecodedText,
  useDOMAnnotations,
  useDOMSelection,
} from "../../shared";
import { resolveCodeLanguage } from "../../shared/code-languages";

export interface CodeViewerOptions {
  language?: string;
  showLineNumbers: boolean;
}

interface Props extends ContentRendererProps {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  options: CodeViewerOptions;
}

interface SearchMatch {
  end: number;
  lineIndex: number;
  start: number;
}

const findMatches = (lines: readonly string[], query: string) => {
  if (!query) return [];
  const needle = query.toLowerCase();
  const matches: SearchMatch[] = [];
  lines.forEach((line, lineIndex) => {
    const haystack = line.toLowerCase();
    let offset = 0;
    while (offset <= haystack.length) {
      const start = haystack.indexOf(needle, offset);
      if (start < 0) break;
      matches.push({ end: start + needle.length, lineIndex, start });
      offset = start + Math.max(needle.length, 1);
    }
  });
  return matches;
};

const CodeLine: FC<{
  current?: SearchMatch;
  line: string;
  lineNumber: number;
  matches: readonly SearchMatch[];
  segments?: readonly TokenSegment[];
  showLineNumbers: boolean;
  sourceStart: number;
}> = ({
  current,
  line,
  lineNumber,
  matches,
  segments,
  showLineNumbers,
  sourceStart,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  return (
    <div className={`${prefixCls}-code__line`} data-line={lineNumber}>
      {showLineNumbers && (
        <span className={`${prefixCls}-code__gutter`} aria-hidden="true">
          {lineNumber}
        </span>
      )}
      <span
        className={`${prefixCls}-code__content`}
        data-source-start={sourceStart}
      >
        <CodeText
          text={line}
          segments={segments}
          emptyPlaceholder=" "
          decorations={matches.map((match) => ({
            start: match.start,
            end: match.end,
            className: `${prefixCls}-code__hit${current === match ? " is-current" : ""}`,
          }))}
        />
      </span>
    </div>
  );
};

export const CodeViewer: FC<Props> = ({
  admission,
  annotations = [],
  content,
  emitSelection,
  fallbackToDownload,
  fileName,
  onLoadingChange,
  fileType,
  locale,
  onViewerStateChange,
  options,
  registerHandle,
  theme,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const t = useMemo(() => createT(locale), [locale]);
  const { error, loading, text } = useDecodedText(content, admission);
  useRendererLoading(onLoadingChange, loading);
  const language = resolveCodeLanguage(fileName, options.language);
  // Adapter.load 已完成语法预加载。正文与 token 在同次 render 提交，避免先显示无色正文。
  const highlightedLines = useMemo(() => {
    return loading ? undefined : highlightCode(text, language);
  }, [language, loading, text]);
  const [query, setQuery] = useState("");
  const [currentIndex, setCurrentIndex] = useState(0);
  const lineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const contentRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => text.split("\n"), [text]);
  const lineStarts = useMemo(() => {
    let offset = 0;
    return lines.map((line) => {
      const start = offset;
      offset += line.length + 1;
      return start;
    });
  }, [lines]);
  const resolveAnnotationRange = useCallback(
    (root: HTMLElement, annotation: FileViewerAnnotation) => {
      const anchor = annotation.anchor as Partial<TextAnchor>;
      return typeof anchor.start === "number" && typeof anchor.end === "number"
        ? createSourceRangeFromOffsets(root, anchor.start, anchor.end)
        : null;
    },
    [],
  );
  useDOMAnnotations({
    annotations,
    resolveRange: resolveAnnotationRange,
    rootRef: contentRef,
  });
  useDOMSelection({
    emitSelection,
    fileType,
    mode: "source",
    rootRef: contentRef,
    sourceText: text,
  });

  useEffect(() => {
    if (!error) return;
    fallbackToDownload("decode-failed");
  }, [error, fallbackToDownload]);

  const matches = useMemo(() => findMatches(lines, query), [lines, query]);
  const searchState = useMemo<ViewerSearchState>(
    () => ({
      current: matches.length > 0 ? currentIndex + 1 : 0,
      partial: admission.mode === "partial",
      status: query ? "ready" : "idle",
      total: matches.length,
    }),
    [admission.mode, currentIndex, matches.length, query],
  );

  useEffect(() => {
    if (currentIndex >= matches.length) setCurrentIndex(0);
  }, [currentIndex, matches.length]);

  useEffect(() => {
    onViewerStateChange({ search: searchState, viewMode: "source" });
  }, [onViewerStateChange, searchState]);

  useEffect(() => {
    const current = matches[currentIndex];
    if (!current) return;
    lineRefs.current
      .get(current.lineIndex)
      ?.scrollIntoView({ block: "center" });
  }, [currentIndex, matches]);

  useEffect(() => {
    const handle: ViewerHandle = {
      search: {
        clear: () => {
          setQuery("");
          setCurrentIndex(0);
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
        },
      },
    };
    registerHandle(handle);
    return () => registerHandle(null);
  }, [matches.length, registerHandle, searchState]);

  const currentMatch = matches[currentIndex];

  // 选区回调会更新宿主状态；源码未变化时复用代码树，避免拖选期间重建所有行。
  const renderedLines = useMemo(
    () => (
      <div className={`${prefixCls}-code__lines`}>
        {lines.map((line, lineIndex) => (
          <div
            key={lineIndex}
            ref={(node) => {
              if (node) lineRefs.current.set(lineIndex, node);
              else lineRefs.current.delete(lineIndex);
            }}
          >
            <CodeLine
              current={currentMatch}
              line={line}
              lineNumber={lineIndex + 1}
              matches={matches.filter((match) => match.lineIndex === lineIndex)}
              segments={highlightedLines?.[lineIndex]}
              showLineNumbers={options.showLineNumbers}
              sourceStart={lineStarts[lineIndex] ?? 0}
            />
          </div>
        ))}
      </div>
    ),
    [
      currentMatch,
      highlightedLines,
      lineStarts,
      lines,
      matches,
      options.showLineNumbers,
      prefixCls,
    ],
  );

  return (
    <div
      className={`${prefixCls}-code`}
      data-file-viewer-code
      data-language={language ?? "plain"}
      data-theme={theme}
      role="region"
      aria-label={fileName}
      aria-busy={loading}
    >
      {admission.mode === "partial" && (
        <div className={`${prefixCls}-code__partial`} role="note">
          {t("text.partial")} {t("search.partial")}
        </div>
      )}
      <div className={`${prefixCls}-code__scroll`} ref={contentRef}>
        {!loading && renderedLines}
      </div>
    </div>
  );
};

export const createCodeViewerComponent = (
  options: CodeViewerOptions,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps> => {
  const CodeViewerWithOptions: FC<ContentRendererProps> = (props) => (
    <CodeViewer {...props} emitSelection={emitSelection} options={options} />
  );
  return CodeViewerWithOptions;
};
