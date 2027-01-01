/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useDecodedText } from "../../shared/useDecodedText";

import { useConfig } from "../../../config-provider";
import {
  type ComponentType,
  type FC,
  type ReactNode,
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
  useDOMAnnotations,
  useDOMSelection,
} from "../../shared";

interface TextViewerOptions {
  showLineNumbers: boolean;
  wrap?: boolean;
}

interface Props extends ContentRendererProps {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  options: TextViewerOptions;
}

interface SearchMatch {
  end: number;
  lineIndex: number;
  start: number;
}

const findMatches = (lines: readonly string[], query: string) => {
  const needle = query.toLowerCase();
  if (!needle) return [];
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

const TextLine: FC<{
  current?: SearchMatch;
  line: string;
  lineNumber: number;
  matches: readonly SearchMatch[];
  showLineNumbers: boolean;
  sourceStart: number;
}> = ({ current, line, lineNumber, matches, showLineNumbers, sourceStart }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const renderContent = () => {
    if (matches.length === 0) return line || " ";
    const nodes: ReactNode[] = [];
    let offset = 0;
    matches.forEach((match, index) => {
      if (match.start > offset) {
        nodes.push(line.slice(offset, match.start));
      }
      nodes.push(
        <mark
          className={
            current === match
              ? `${prefixCls}-text__hit is-current`
              : `${prefixCls}-text__hit`
          }
          key={`${match.start}-${match.end}-${index}`}
        >
          {line.slice(match.start, match.end)}
        </mark>,
      );
      offset = match.end;
    });
    if (offset < line.length) nodes.push(line.slice(offset));
    return nodes;
  };

  return (
    <div className={`${prefixCls}-text__line`} data-line={lineNumber}>
      {showLineNumbers && (
        <span className={`${prefixCls}-text__gutter`} aria-hidden="true">
          {lineNumber}
        </span>
      )}
      <span
        className={`${prefixCls}-text__content`}
        data-source-start={sourceStart}
      >
        {renderContent()}
      </span>
    </div>
  );
};

export const TextViewer: FC<Props> = ({
  admission,
  annotations = [],
  content,
  emitSelection,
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
  const { text, loading, error } = useDecodedText(content, admission);
  useRendererLoading(onLoadingChange, loading);
  const [query, setQuery] = useState("");
  const [currentIndex, setCurrentIndex] = useState(0);
  const lineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (error) console.error("TextViewer failed to decode content", error);
  }, [error]);

  const lines = useMemo(
    () => (loading ? [] : text.split("\n")),
    [loading, text],
  );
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
  const matches = useMemo(() => findMatches(lines, query), [lines, query]);
  const searchState = useMemo<ViewerSearchState>(
    () => ({
      current: matches.length === 0 ? 0 : currentIndex + 1,
      partial: admission.mode === "partial",
      status: query ? "ready" : "idle",
      total: matches.length,
    }),
    [admission.mode, currentIndex, matches.length, query],
  );

  useEffect(() => {
    onViewerStateChange({ search: searchState, viewMode: "source" });
  }, [onViewerStateChange, searchState]);

  useEffect(() => {
    setCurrentIndex(0);
  }, []);

  useEffect(() => {
    if (currentIndex >= matches.length) setCurrentIndex(0);
  }, [currentIndex, matches.length]);

  useEffect(() => {
    const current = matches[currentIndex];
    if (!current) return;
    lineRefs.current
      .get(current.lineIndex)
      ?.scrollIntoView({ block: "center" });
  }, [currentIndex, matches]);

  useEffect(() => {
    const getState = () => searchState;
    const handle: ViewerHandle = {
      search: {
        clear: () => {
          setQuery("");
          setCurrentIndex(0);
        },
        getState,
        next: () =>
          setCurrentIndex((value) =>
            matches.length === 0 ? 0 : (value + 1) % matches.length,
          ),
        prev: () =>
          setCurrentIndex((value) =>
            matches.length === 0
              ? 0
              : (value - 1 + matches.length) % matches.length,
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

  const renderBody = () => {
    return (
      <div className={`${prefixCls}-text__lines`}>
        {lines.map((line, lineIndex) => {
          const lineMatches = matches.filter(
            (match) => match.lineIndex === lineIndex,
          );
          return (
            <div
              key={lineIndex}
              ref={(node) => {
                if (node) lineRefs.current.set(lineIndex, node);
                else lineRefs.current.delete(lineIndex);
              }}
            >
              <TextLine
                current={currentMatch}
                line={line}
                lineNumber={lineIndex + 1}
                matches={lineMatches}
                showLineNumbers={options.showLineNumbers}
                sourceStart={lineStarts[lineIndex] ?? 0}
              />
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div
      className={`${prefixCls}-text`}
      data-file-viewer-text
      data-theme={theme}
      data-wrap={options.wrap ?? false}
      role="region"
      aria-label={fileName}
      aria-busy={loading}
    >
      {admission.mode === "partial" ? (
        <div className={`${prefixCls}-text__partial`} role="note">
          {t("text.partial")} {t("search.partial")}
        </div>
      ) : null}
      <div className={`${prefixCls}-text__scroll`} ref={contentRef}>
        {renderBody()}
      </div>
    </div>
  );
};

export const createTextViewerComponent = (
  options: TextViewerOptions,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): ComponentType<ContentRendererProps> => {
  const TextViewerWithOptions: FC<ContentRendererProps> = (props) => {
    return (
      <TextViewer {...props} emitSelection={emitSelection} options={options} />
    );
  };
  return TextViewerWithOptions;
};

export default TextViewer;
