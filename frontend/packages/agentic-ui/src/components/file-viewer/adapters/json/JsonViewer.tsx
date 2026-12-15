/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { Button } from "@arco-design/web-react";
import clsx from "clsx";
import { ChevronRight, ChevronUp, Ellipsis } from "lucide-react";
import {
  type FC,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";

import type {
  ContentRendererProps,
  FileViewerSelection,
  ViewerHandle,
  ViewerSearchState,
} from "../../core/types";
import { useDecodedText } from "../../shared";
import { CodeViewer } from "../code/CodeViewer";
import type { JsonAdapterOptions } from "./index";
import {
  buildVisibleNodes,
  type FlatNode,
  getJsonNodePathSegments,
  parseJsonRecord,
} from "./model";
import type {
  JsonEntrySelectionPayload,
  JsonPreviewSelectionPayload,
  JsonSelectionValueType,
  JsonStringFragmentSelectionPayload,
} from "./types";

import { useConfig } from "../../../config-provider";

const MAX_SEARCH_HITS = 10_000;

const SIMPLE_LODASH_KEY = /^[A-Za-z_$][\w$]*$/;

export const toLodashPath = (segments: readonly (string | number)[]): string =>
  segments
    .map((segment, index) => {
      if (typeof segment === "number") return `[${segment}]`;
      if (SIMPLE_LODASH_KEY.test(segment)) {
        return index === 0 ? segment : `.${segment}`;
      }
      return `[${JSON.stringify(segment)}]`;
    })
    .join("");

const getJsonValueType = (value: unknown): JsonSelectionValueType => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  return "null";
};

const getNodeValue = (record: JsonRecord, node: FlatNode): unknown => {
  if (node.kind === "error") return undefined;
  try {
    return JSON.parse(
      record.text.slice(node.valueOffset, node.valueOffset + node.valueLength),
    );
  } catch {
    return undefined;
  }
};

const getElementRects = (element: Element): readonly DOMRectReadOnly[] =>
  Array.from(element.getClientRects(), (rect) =>
    DOMRectReadOnly.fromRect({
      height: rect.height,
      width: rect.width,
      x: rect.x,
      y: rect.y,
    }),
  );

const getSelectionRects = (range: Range): readonly DOMRectReadOnly[] =>
  Array.from(range.getClientRects(), (rect) =>
    DOMRectReadOnly.fromRect({
      height: rect.height,
      width: rect.width,
      x: rect.x,
      y: rect.y,
    }),
  );

const getDecodedStringBoundaryMap = (raw: string) => {
  const boundaries = new Map<number, number>([[0, 0]]);
  let rawOffset = 0;
  let valueOffset = 0;
  while (rawOffset < raw.length) {
    let tokenLength = 1;
    if (raw[rawOffset] === "\\") {
      tokenLength =
        raw[rawOffset + 1] === "u" &&
        /^[\da-f]{4}$/i.test(raw.slice(rawOffset + 2, rawOffset + 6))
          ? 6
          : 2;
    } else {
      const codePoint = raw.codePointAt(rawOffset);
      tokenLength = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    }
    const token = raw.slice(rawOffset, rawOffset + tokenLength);
    let decoded: string;
    try {
      decoded = JSON.parse(`"${token}"`) as string;
    } catch {
      return undefined;
    }
    rawOffset += tokenLength;
    valueOffset += decoded.length;
    boundaries.set(rawOffset, valueOffset);
  }
  return boundaries;
};

interface JsonStringDomSelection {
  fragment: string;
  full: boolean;
  range: { end: number; start: number };
  rects: readonly DOMRectReadOnly[];
}

const getStringSelection = (
  element: HTMLElement,
  raw: string,
  value: string,
): JsonStringDomSelection | undefined => {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return undefined;
  }
  const domRange = selection.getRangeAt(0);
  if (
    !element.contains(domRange.startContainer) ||
    !element.contains(domRange.endContainer)
  ) {
    return undefined;
  }
  const prefixRange = document.createRange();
  prefixRange.selectNodeContents(element);
  prefixRange.setEnd(domRange.startContainer, domRange.startOffset);
  const rawStart = prefixRange.toString().length;
  const rawEnd = rawStart + domRange.toString().length;
  const boundaries = getDecodedStringBoundaryMap(raw);
  const start = boundaries?.get(rawStart);
  const end = boundaries?.get(rawEnd);
  if (start === undefined || end === undefined || end <= start)
    return undefined;
  const fragment = value.slice(start, end);
  return {
    fragment,
    full: start === 0 && end === value.length,
    range: { end, start },
    rects: getSelectionRects(domRange),
  };
};

const JsonTreeScroller = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<"div">
>(({ className, ...props }, ref) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  return (
    <div
      {...props}
      ref={ref}
      className={clsx(`${prefixCls}-json__scroller`, className)}
    />
  );
});

JsonTreeScroller.displayName = "JsonTreeScroller";

const jsonTreeVirtuosoComponents = {
  Scroller: JsonTreeScroller,
};

interface Props extends ContentRendererProps {
  defaultExpandDepth: number;
  emitSelection?: (selection: FileViewerSelection | null) => void;
  wrap?: boolean;
  stringPreviewLength?: number;
}

interface JsonRecord {
  line: number;
  text: string;
}

interface SearchHit {
  nodeId: number;
  recordIndex: number;
}

interface InteractionState {
  collapsed: Set<number>;
  expanded: Set<number>;
}

const EMPTY_INTERACTION: InteractionState = {
  collapsed: new Set(),
  expanded: new Set(),
};

const getRecords = (text: string, jsonl: boolean): JsonRecord[] => {
  if (!jsonl) return [{ line: 1, text }];
  return text
    .split("\n")
    .map((record, index) => ({ line: index + 1, text: record }))
    .filter((record) => record.text.trim().length > 0);
};

export const findJsonHits = (
  records: readonly ReturnType<typeof parseJsonRecord>[],
  query: string,
) => {
  if (!query) return [];
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    for (const node of records[recordIndex].nodes) {
      const key = node.keyPreview?.toLowerCase() ?? "";
      const value = node.valuePreview?.toLowerCase() ?? "";
      if (key.includes(needle) || value.includes(needle)) {
        hits.push({ nodeId: node.id, recordIndex });
        if (hits.length >= MAX_SEARCH_HITS) return hits;
      }
    }
  }
  return hits;
};

const highlightText = (
  text: string,
  query: string,
  prefixCls: string,
): ReactNode => {
  if (!query) return text;
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  const start = lower.indexOf(needle);
  if (start < 0) return text;
  return (
    <>
      {text.slice(0, start)}
      <mark className={`${prefixCls}-json__hit`}>
        {text.slice(start, start + query.length)}
      </mark>
      {text.slice(start + query.length)}
    </>
  );
};

const getStringPreview = (raw: string, limit: number): string => {
  let end = 0;
  // 保留原文转义和 Unicode 字符边界，使折叠后的拖选仍能映射到完整值。
  while (end < raw.length) {
    let size =
      raw[end] === "\\"
        ? raw[end + 1] === "u"
          ? 6
          : 2
        : (raw.codePointAt(end) ?? 0) > 0xffff
          ? 2
          : 1;
    if (
      size === 6 &&
      /^\\u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}$/.test(
        raw.slice(end, end + 12),
      )
    ) {
      size = 12;
    }
    if (end + size > limit) break;
    end += size;
  }
  return raw.slice(0, end);
};

const JsonTreeRow: FC<{
  collapsed: boolean;
  current: boolean;
  node: FlatNode;
  pathSegments: readonly (string | number)[];
  selectionKey: string | number | null;
  onSelect: (
    node: FlatNode,
    selectionKey: string | number,
    target: "key" | "value",
    element: HTMLElement,
    fragment?: Pick<JsonStringFragmentSelectionPayload, "fragment" | "range">,
    selectionRects?: readonly DOMRectReadOnly[],
  ) => void;
  onToggle: (node: FlatNode) => void;
  query: string;
  selectable: boolean;
  selected: boolean;
  stringExpanded: boolean;
  stringPreviewLength?: number;
  onToggleString: (node: FlatNode) => void;
  locale: ContentRendererProps["locale"];
}> = ({
  collapsed,
  current,
  node,
  pathSegments,
  selectionKey,
  onSelect,
  onToggle,
  query,
  selectable,
  selected,
  stringExpanded,
  stringPreviewLength,
  onToggleString,
  locale,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const isContainer = node.kind === "object" || node.kind === "array";
  const open = node.kind === "array" ? "[" : "{";
  const close = node.kind === "array" ? "]" : "}";
  const summary =
    node.kind === "array"
      ? `[…] ${node.childCount} items`
      : `{…} ${node.childCount} keys`;
  const canSelect = selectable && selectionKey !== null;
  const rawString =
    node.kind === "string" && node.valuePreview
      ? node.valuePreview.slice(1, -1)
      : undefined;
  const stringValue =
    node.kind === "string" && node.valuePreview
      ? (() => {
          try {
            return JSON.parse(node.valuePreview) as string;
          } catch {
            return undefined;
          }
        })()
      : undefined;
  const pointerStart = useRef<{ x: number; y: number } | undefined>(undefined);
  const canCollapseString =
    rawString !== undefined &&
    stringPreviewLength !== undefined &&
    Number.isInteger(stringPreviewLength) &&
    stringPreviewLength > 0 &&
    rawString.length > stringPreviewLength;
  const searchRevealsString =
    Boolean(query) &&
    Boolean(node.valuePreview?.toLowerCase().includes(query.toLowerCase()));
  const stringCollapsed =
    canCollapseString && !stringExpanded && !searchRevealsString;
  const preview = stringCollapsed
    ? getStringPreview(rawString ?? "", stringPreviewLength!)
    : (rawString ?? "");

  const stringToggleLabel =
    locale === "zh-CN"
      ? stringCollapsed
        ? "展开完整字符串"
        : "收起字符串"
      : stringCollapsed
        ? "Expand string"
        : "Collapse string";

  const renderValue = () => {
    if (node.kind === "error") {
      return (
        <span className={`${prefixCls}-json__error`}>{node.valuePreview}</span>
      );
    }
    if (node.role === "open") {
      return collapsed ? summary : open;
    }
    if (node.role === "close") return close;
    if (node.kind === "string" && stringValue !== undefined) {
      return (
        <>
          <span className={`${prefixCls}-json__quote`}>&quot;</span>
          <span className={`${prefixCls}-json__string-content`}>
            {highlightText(preview, query, prefixCls)}
          </span>
          <span className={`${prefixCls}-json__quote`}>&quot;</span>
        </>
      );
    }
    return highlightText(node.valuePreview ?? "", query, prefixCls);
  };

  const selectValue = (event: MouseEvent<HTMLSpanElement>) => {
    if (!canSelect || stringValue === undefined) {
      if (canSelect) {
        onSelect(
          node,
          selectionKey as string | number,
          "value",
          event.currentTarget,
        );
      }
      return;
    }
    const content = event.currentTarget.querySelector<HTMLElement>(
      `.${prefixCls}-json__string-content`,
    );
    const fragment =
      content && rawString !== undefined
        ? getStringSelection(content, rawString, stringValue)
        : undefined;
    if (fragment) {
      onSelect(
        node,
        selectionKey as string | number,
        "value",
        event.currentTarget,
        fragment.full
          ? undefined
          : { fragment: fragment.fragment, range: fragment.range },
        fragment.rects,
      );
      return;
    }
    const pointer = pointerStart.current;
    if (
      pointer &&
      (Math.abs(event.clientX - pointer.x) > 3 ||
        Math.abs(event.clientY - pointer.y) > 3)
    ) {
      return;
    }
    onSelect(
      node,
      selectionKey as string | number,
      "value",
      event.currentTarget,
    );
  };

  return (
    <div
      className={clsx(`${prefixCls}-json__row`, {
        "is-current": current,
        "is-selectable": canSelect,
        "is-selected": selected,
      })}
      data-json-path={canSelect ? toLodashPath(pathSegments) : undefined}
    >
      <span className={`${prefixCls}-json__gutter`} aria-hidden="true">
        {node.line}
      </span>
      <span
        className={`${prefixCls}-json__main`}
        style={{ paddingLeft: node.depth * 18 }}
      >
        {isContainer && node.role === "open" ? (
          <Button
            className={clsx(`${prefixCls}-json__toggle`, {
              "is-collapsed": collapsed,
            })}
            htmlType="button"
            icon={<ChevronRight size={14} aria-hidden="true" />}
            iconOnly
            shape="circle"
            size="mini"
            type="text"
            aria-expanded={!collapsed}
            onClick={(event) => {
              event.stopPropagation();
              onToggle(node);
            }}
          />
        ) : (
          <span className={`${prefixCls}-json__toggle-placeholder`} />
        )}
        {node.keyPreview && (
          <>
            {canSelect ? (
              <button
                className={`${prefixCls}-json__key token property`}
                data-json-selection-target="key"
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onSelect(
                    node,
                    selectionKey as string | number,
                    "key",
                    event.currentTarget,
                  );
                }}
              >
                {highlightText(node.keyPreview, query, prefixCls)}
              </button>
            ) : (
              <span className="token property">
                {highlightText(node.keyPreview, query, prefixCls)}
              </span>
            )}
            <span className="token punctuation">: </span>
          </>
        )}
        <span
          className={clsx(`${prefixCls}-json__value-group`, {
            "is-string": node.kind === "string",
          })}
        >
          <span
            className={clsx(`${prefixCls}-json__value token`, node.kind, {
              "is-selectable": canSelect,
            })}
            data-json-selection-target={canSelect ? "value" : undefined}
            role={canSelect ? "button" : undefined}
            tabIndex={canSelect ? 0 : undefined}
            onClick={(event) => {
              if (!canSelect) return;
              event.stopPropagation();
              selectValue(event);
            }}
            onPointerDown={(event: PointerEvent<HTMLSpanElement>) => {
              if (canSelect) {
                pointerStart.current = { x: event.clientX, y: event.clientY };
              }
            }}
            onKeyDown={(event) => {
              if (canSelect && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                onSelect(
                  node,
                  selectionKey as string | number,
                  "value",
                  event.currentTarget,
                );
              }
            }}
          >
            {renderValue()}
          </span>
          {canCollapseString && (
            <button
              className={`${prefixCls}-json__string-toggle`}
              type="button"
              aria-label={stringToggleLabel}
              title={stringToggleLabel}
              aria-expanded={!stringCollapsed}
              disabled={searchRevealsString}
              onClick={(event) => {
                event.stopPropagation();
                onToggleString(node);
              }}
            >
              {stringCollapsed ? (
                <Ellipsis size={14} aria-hidden="true" />
              ) : (
                <ChevronUp size={14} aria-hidden="true" />
              )}
            </button>
          )}
          {node.hasComma && <span className="token punctuation">,</span>}
        </span>
      </span>
    </div>
  );
};

const JsonTreePreview: FC<Props> = ({
  active,
  admission,
  annotations,
  capabilities,
  content,
  defaultExpandDepth,
  env,
  fallbackToDownload,
  fileName,
  onLoadingChange,
  fileType,
  locale,
  onViewerStateChange,
  reportError,
  registerHandle,
  resources,
  theme,
  viewMode,
  emitSelection,
  wrap = false,
  stringPreviewLength,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const { text, loading } = useDecodedText(content, admission);
  const jsonl =
    fileType === "jsonl" ||
    (fileName?.toLowerCase().endsWith(".jsonl") ?? false);
  const records = useMemo(() => getRecords(text, jsonl), [jsonl, text]);
  const parsedRecords = useMemo(
    () =>
      records.map((record) => parseJsonRecord(record.text, record.line - 1)),
    [records],
  );
  const [stringExpansion, setStringExpansion] = useState(() => ({
    records: parsedRecords,
    nodes: new Set<FlatNode>(),
  }));
  if (stringExpansion.records !== parsedRecords) {
    setStringExpansion({ records: parsedRecords, nodes: new Set() });
  }
  const toggleString = (node: FlatNode) => {
    setStringExpansion((previous) => {
      const next = new Set(previous.nodes);
      if (next.has(node)) next.delete(node);
      else next.add(node);
      return { records: parsedRecords, nodes: next };
    });
  };
  const [currentPage, setCurrentPage] = useState(0);
  const [interactions, setInteractions] = useState<
    Map<number, InteractionState>
  >(new Map());
  const [query, setQuery] = useState("");
  const [currentHitIndex, setCurrentHitIndex] = useState(0);
  const [selectedNode, setSelectedNode] = useState<{
    nodeId: number;
    recordIndex: number;
    target: JsonPreviewSelectionPayload["target"];
  }>();
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const currentRecord = parsedRecords[currentPage];
  const sourceFallback =
    !jsonl &&
    (admission.mode === "partial" ||
      Boolean(text && currentRecord && !currentRecord.valid));
  useRendererLoading(sourceFallback ? undefined : onLoadingChange, loading);
  const interaction = interactions.get(currentPage) ?? EMPTY_INTERACTION;
  const visible = useMemo(
    () =>
      buildVisibleNodes(
        currentRecord?.nodes ?? [],
        interaction.collapsed,
        interaction.expanded,
        defaultExpandDepth,
      ),
    [currentRecord, defaultExpandDepth, interaction],
  );
  const hits = useMemo(
    () => findJsonHits(parsedRecords, query),
    [parsedRecords, query],
  );
  const currentHit = hits[currentHitIndex];
  const searchState = useMemo<ViewerSearchState>(
    () => ({
      current: hits.length > 0 ? currentHitIndex + 1 : 0,
      partial: admission.mode === "partial",
      status: query ? "ready" : "idle",
      total: hits.length,
    }),
    [admission.mode, currentHitIndex, hits.length, query],
  );

  const updateInteraction = useCallback(
    (
      recordIndex: number,
      updater: (state: InteractionState) => InteractionState,
    ) => {
      setInteractions((current) => {
        const next = new Map(current);
        next.set(
          recordIndex,
          updater(current.get(recordIndex) ?? EMPTY_INTERACTION),
        );
        return next;
      });
    },
    [],
  );

  const clearSelection = useCallback(() => {
    if (!emitSelection) return;
    setSelectedNode(undefined);
    emitSelection(null);
    document.getSelection()?.removeAllRanges();
  }, [emitSelection]);

  const selectNode = useCallback(
    (
      rowNode: FlatNode,
      selectionKey: string | number,
      target: "key" | "value",
      element: HTMLElement,
      fragment?: Pick<JsonStringFragmentSelectionPayload, "fragment" | "range">,
      selectionRects?: readonly DOMRectReadOnly[],
    ) => {
      if (!emitSelection) return;
      const node =
        rowNode.role === "close"
          ? currentRecord?.nodes[rowNode.parent]
          : rowNode;
      if (!node) return;
      if (
        !fragment &&
        selectedNode?.nodeId === node.id &&
        selectedNode.recordIndex === currentPage &&
        selectedNode.target === target
      ) {
        clearSelection();
        return;
      }
      const record = records[currentPage];
      if (!record) return;
      const value = getNodeValue(record, node);
      if (value === undefined && node.kind !== "null") return;
      const nodePathSegments = getJsonNodePathSegments(
        currentRecord?.nodes ?? [],
        node,
      );
      const pathSegments = jsonl
        ? ([currentPage, ...nodePathSegments] as const)
        : nodePathSegments;
      const common = {
        key: selectionKey,
        path: toLodashPath(pathSegments),
        pathSegments,
      } as const;
      const payload: JsonPreviewSelectionPayload = fragment
        ? {
            ...common,
            fragment: fragment.fragment,
            range: fragment.range,
            target: "value-fragment",
            type: "json-string-fragment",
            value: value as string,
            valueType: "string",
          }
        : ({
            ...common,
            target,
            type: "json-entry",
            value,
            valueType: getJsonValueType(value),
          } satisfies JsonEntrySelectionPayload);
      setSelectedNode({
        nodeId: node.id,
        recordIndex: currentPage,
        target: payload.target,
      });
      emitSelection({
        anchor: {
          rects:
            selectionRects && selectionRects.length > 0
              ? selectionRects
              : getElementRects(element),
        },
        fileType,
        payload,
        viewMode: viewMode ?? "preview",
      });
    },
    [
      clearSelection,
      currentPage,
      currentRecord,
      emitSelection,
      fileType,
      jsonl,
      records,
      selectedNode,
      viewMode,
    ],
  );

  const toggleNode = (node: FlatNode) => {
    updateInteraction(currentPage, (state) => {
      const collapsed = new Set(state.collapsed);
      const expanded = new Set(state.expanded);
      const defaultsToCollapsed = node.depth >= defaultExpandDepth;
      const isCollapsed =
        collapsed.has(node.id) ||
        (defaultsToCollapsed && !expanded.has(node.id));
      if (isCollapsed) {
        collapsed.delete(node.id);
        expanded.add(node.id);
      } else {
        expanded.delete(node.id);
        collapsed.add(node.id);
        const nodes = currentRecord?.nodes ?? [];
        for (let i = node.childStart; i < node.childEnd; i++) {
          const child = nodes[i];
          if (child?.role === "open") {
            expanded.delete(child.id);
            collapsed.add(child.id);
          }
        }
      }
      return { collapsed, expanded };
    });
  };

  useEffect(() => {
    if (
      selectedNode !== undefined &&
      selectedNode.recordIndex !== currentPage
    ) {
      clearSelection();
    }
  }, [clearSelection, currentPage, selectedNode]);

  useEffect(() => {
    if (currentHitIndex >= hits.length) setCurrentHitIndex(0);
  }, [currentHitIndex, hits.length]);

  useEffect(() => {
    onViewerStateChange({ search: searchState, viewMode: "preview" });
  }, [onViewerStateChange, searchState]);

  useEffect(() => {
    const handle: ViewerHandle = {
      search: {
        clear: () => {
          setQuery("");
          setCurrentHitIndex(0);
        },
        getState: () => searchState,
        next: () =>
          setCurrentHitIndex((value) =>
            hits.length > 0 ? (value + 1) % hits.length : 0,
          ),
        prev: () =>
          setCurrentHitIndex((value) =>
            hits.length > 0 ? (value - 1 + hits.length) % hits.length : 0,
          ),
        query: (value) => {
          setQuery(value);
          setCurrentHitIndex(0);
        },
      },
    };
    registerHandle(handle);
    return () => registerHandle(null);
  }, [hits.length, registerHandle, searchState]);

  useEffect(() => {
    if (!currentHit) return;
    if (currentPage !== currentHit.recordIndex) {
      setCurrentPage(currentHit.recordIndex);
      return;
    }
    const nodes = currentRecord?.nodes ?? [];
    updateInteraction(currentPage, (state) => {
      const collapsed = new Set(state.collapsed);
      const expanded = new Set(state.expanded);
      let parent = nodes[currentHit.nodeId]?.parent ?? -1;
      while (parent >= 0) {
        collapsed.delete(parent);
        expanded.add(parent);
        parent = nodes[parent]?.parent ?? -1;
      }
      return { collapsed, expanded };
    });
  }, [currentHit, currentPage, currentRecord, updateInteraction]);

  useEffect(() => {
    if (!currentHit || currentPage !== currentHit.recordIndex) return;
    const index = visible.indexOf(currentHit.nodeId);
    if (index >= 0) {
      virtuosoRef.current?.scrollToIndex({ align: "center", index });
    }
  }, [currentHit, currentPage, visible]);

  if (sourceFallback) {
    return (
      <CodeViewer
        active={active}
        emitSelection={emitSelection}
        admission={admission}
        annotations={annotations}
        capabilities={capabilities}
        content={content}
        env={env}
        fallbackToDownload={fallbackToDownload}
        fileName={fileName}
        fileType={fileType}
        locale={locale}
        mode="content-based"
        onViewerStateChange={onViewerStateChange}
        onLoadingChange={onLoadingChange}
        options={{ language: "json", showLineNumbers: true }}
        reportError={reportError}
        registerHandle={registerHandle}
        resources={resources}
        theme={theme}
        viewMode="source"
      />
    );
  }

  const currentNodes = currentRecord?.nodes ?? [];
  const selectedRoot =
    selectedNode?.recordIndex === currentPage
      ? currentNodes[selectedNode.nodeId]
      : undefined;

  return (
    <div
      className={`${prefixCls}-json`}
      data-file-viewer-json
      data-selection-enabled={emitSelection ? true : undefined}
      data-theme={theme}
      data-wrap={wrap}
      role="region"
      aria-label={fileName}
      onKeyDown={(event) => {
        if (event.key === "Escape" && selectedNode) {
          event.stopPropagation();
          clearSelection();
        }
      }}
      onClick={(event) => {
        if (
          emitSelection &&
          !(event.target as Element).closest("[data-json-selection-target]") &&
          !(event.target as Element).closest(`.${prefixCls}-json__toggle`) &&
          !(event.target as Element).closest(`.${prefixCls}-json__pager`)
        ) {
          clearSelection();
        }
      }}
    >
      {admission.mode === "partial" && (
        <div className={`${prefixCls}-json__partial`} role="note">
          Partial preview
        </div>
      )}
      {records.length > 1 && (
        <div className={`${prefixCls}-json__pager`}>
          <Button
            htmlType="button"
            size="small"
            type="secondary"
            disabled={currentPage === 0}
            onClick={() => setCurrentPage((page) => Math.max(0, page - 1))}
          >
            Previous record
          </Button>
          <span>
            {currentPage + 1} / {records.length}
          </span>
          <Button
            htmlType="button"
            size="small"
            type="secondary"
            disabled={currentPage >= records.length - 1}
            onClick={() =>
              setCurrentPage((page) => Math.min(records.length - 1, page + 1))
            }
          >
            Next record
          </Button>
        </div>
      )}
      <div className={`${prefixCls}-json__viewport`}>
        <Virtuoso
          components={jsonTreeVirtuosoComponents}
          data={visible}
          ref={virtuosoRef}
          computeItemKey={(_, nodeId) => nodeId}
          itemContent={(_, nodeId) => {
            const node = currentNodes[nodeId];
            if (!node) return null;
            const defaultsToCollapsed =
              node.role === "open" && node.depth >= defaultExpandDepth;
            const collapsed =
              interaction.collapsed.has(node.id) ||
              (defaultsToCollapsed && !interaction.expanded.has(node.id));
            const selectionNode =
              node.role === "close" ? currentNodes[node.parent] : node;
            if (!selectionNode) return null;
            const nodePathSegments = getJsonNodePathSegments(
              currentNodes,
              selectionNode,
            );
            const pathSegments = jsonl
              ? [currentPage, ...nodePathSegments]
              : nodePathSegments;
            const selectionKey =
              selectionNode.key ??
              (jsonl && selectionNode.parent < 0 ? currentPage : null);
            return (
              <JsonTreeRow
                collapsed={collapsed}
                current={
                  currentHit?.recordIndex === currentPage &&
                  currentHit.nodeId === node.id
                }
                node={node}
                pathSegments={pathSegments}
                selectionKey={selectionKey}
                onSelect={selectNode}
                onToggle={toggleNode}
                query={query}
                selectable={emitSelection !== undefined}
                selected={
                  selectedRoot !== undefined &&
                  node.valueOffset >= selectedRoot.valueOffset &&
                  node.valueOffset <
                    selectedRoot.valueOffset + selectedRoot.valueLength
                }
                stringExpanded={stringExpansion.nodes.has(node)}
                stringPreviewLength={wrap ? stringPreviewLength : undefined}
                onToggleString={toggleString}
                locale={locale}
              />
            );
          }}
        />
      </div>
    </div>
  );
};

export const JsonViewer: FC<Props> = (props) => {
  if (props.viewMode === "source") {
    return (
      <CodeViewer
        {...props}
        emitSelection={props.emitSelection}
        options={{ language: "json", showLineNumbers: true }}
      />
    );
  }
  return <JsonTreePreview {...props} />;
};

export const createJsonViewerComponent = (
  defaultExpandDepth: number,
  emitSelection?: (selection: FileViewerSelection | null) => void,
  options: Pick<JsonAdapterOptions, "wrap" | "stringPreviewLength"> = {},
): FC<ContentRendererProps> => {
  const JsonViewerWithOptions: FC<ContentRendererProps> = (props) => (
    <JsonViewer
      {...props}
      defaultExpandDepth={defaultExpandDepth}
      emitSelection={emitSelection}
      wrap={options.wrap}
      stringPreviewLength={options.stringPreviewLength}
    />
  );
  return JsonViewerWithOptions;
};
