/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
'use client';

import type { Ref } from 'react';
import { useRendererLoading } from '../../core/use-renderer-loading';

import { Button } from '@arco-design/web-react';
import clsx from 'clsx';

import {
  type FC,
  type ComponentPropsWithoutRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

import type {
  ContentRendererProps,
  FileViewerSelection,
  ViewerHandle,
  ViewerSearchState,
} from '../../core/types';
import { useDecodedText } from '../../shared';
import { CodeViewer } from '../code/CodeViewer';
import type { JsonAdapterOptions } from './index';
import { buildVisibleNodes, type FlatNode, getJsonNodePathSegments, parseJsonRecord } from './model';
import type {
  JsonEntrySelectionPayload,
  JsonPreviewSelectionPayload,
  JsonSelectionValueType,
  JsonStringFragmentSelectionPayload,
} from './types';

import { useConfig } from '../../../config-provider';

import { JsonTreeRow } from './JsonTreeRow';
import { toLodashPath } from './json-row-content';

const MAX_SEARCH_HITS = 10_000;

const getJsonValueType = (value: unknown): JsonSelectionValueType => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'null';
};

const getNodeValue = (record: JsonRecord, node: FlatNode): unknown => {
  if (node.kind === 'error') return undefined;
  try {
    return JSON.parse(record.text.slice(node.valueOffset, node.valueOffset + node.valueLength));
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

const JsonTreeScroller = ({
  ref,
  className,
  ...props
}: ComponentPropsWithoutRef<'div'> & { ref?: Ref<HTMLDivElement> }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls('file-viewer');
  return <div {...props} ref={ref} className={clsx(`${prefixCls}-json__scroller`, className)} />;
};

JsonTreeScroller.displayName = 'JsonTreeScroller';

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
    .split('\n')
    .map((record, index) => ({ line: index + 1, text: record }))
    .filter((record) => record.text.trim().length > 0);
};

export const findJsonHits = (records: readonly ReturnType<typeof parseJsonRecord>[], query: string) => {
  if (!query) return [];
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    for (const node of records[recordIndex].nodes) {
      const key = node.keyPreview?.toLowerCase() ?? '';
      const value = node.valuePreview?.toLowerCase() ?? '';
      if (key.includes(needle) || value.includes(needle)) {
        hits.push({ nodeId: node.id, recordIndex });
        if (hits.length >= MAX_SEARCH_HITS) return hits;
      }
    }
  }
  return hits;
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
  const prefixCls = agenticConfig.getPrefixCls('file-viewer');
  const { text, loading } = useDecodedText(content, admission);
  const jsonl = fileType === 'jsonl' || (fileName?.toLowerCase().endsWith('.jsonl') ?? false);
  const records = useMemo(() => getRecords(text, jsonl), [jsonl, text]);
  const parsedRecords = useMemo(
    () => records.map((record) => parseJsonRecord(record.text, record.line - 1)),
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
  const [interactions, setInteractions] = useState<Map<number, InteractionState>>(new Map());
  const [query, setQuery] = useState('');
  const [currentHitIndex, setCurrentHitIndex] = useState(0);
  const [selectedNode, setSelectedNode] = useState<{
    nodeId: number;
    recordIndex: number;
    target: JsonPreviewSelectionPayload['target'];
  }>();
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const currentRecord = parsedRecords[currentPage];
  const sourceFallback =
    !jsonl && (admission.mode === 'partial' || Boolean(text && currentRecord && !currentRecord.valid));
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
  const hits = useMemo(() => findJsonHits(parsedRecords, query), [parsedRecords, query]);
  const currentHit = hits[currentHitIndex];
  const searchState = useMemo<ViewerSearchState>(
    () => ({
      current: hits.length > 0 ? currentHitIndex + 1 : 0,
      partial: admission.mode === 'partial',
      status: query ? 'ready' : 'idle',
      total: hits.length,
    }),
    [admission.mode, currentHitIndex, hits.length, query],
  );

  const updateInteraction = useCallback(
    (recordIndex: number, updater: (state: InteractionState) => InteractionState) => {
      setInteractions((current) => {
        const next = new Map(current);
        next.set(recordIndex, updater(current.get(recordIndex) ?? EMPTY_INTERACTION));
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
      target: 'key' | 'value',
      element: HTMLElement,
      fragment?: Pick<JsonStringFragmentSelectionPayload, 'fragment' | 'range'>,
      selectionRects?: readonly DOMRectReadOnly[],
    ) => {
      if (!emitSelection) return;
      const node = rowNode.role === 'close' ? currentRecord?.nodes[rowNode.parent] : rowNode;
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
      if (value === undefined && node.kind !== 'null') return;
      const nodePathSegments = getJsonNodePathSegments(currentRecord?.nodes ?? [], node);
      const pathSegments = jsonl ? ([currentPage, ...nodePathSegments] as const) : nodePathSegments;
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
            target: 'value-fragment',
            type: 'json-string-fragment',
            value: value as string,
            valueType: 'string',
          }
        : ({
            ...common,
            target,
            type: 'json-entry',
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
          rects: selectionRects && selectionRects.length > 0 ? selectionRects : getElementRects(element),
        },
        fileType,
        payload,
        viewMode: viewMode ?? 'preview',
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
      const isCollapsed = collapsed.has(node.id) || (defaultsToCollapsed && !expanded.has(node.id));
      if (isCollapsed) {
        collapsed.delete(node.id);
        expanded.add(node.id);
      } else {
        expanded.delete(node.id);
        collapsed.add(node.id);
        const nodes = currentRecord?.nodes ?? [];
        for (let i = node.childStart; i < node.childEnd; i++) {
          const child = nodes[i];
          if (child?.role === 'open') {
            expanded.delete(child.id);
            collapsed.add(child.id);
          }
        }
      }
      return { collapsed, expanded };
    });
  };

  useEffect(() => {
    if (selectedNode !== undefined && selectedNode.recordIndex !== currentPage) {
      clearSelection();
    }
  }, [clearSelection, currentPage, selectedNode]);

  useEffect(() => {
    if (currentHitIndex >= hits.length) setCurrentHitIndex(0);
  }, [currentHitIndex, hits.length]);

  useEffect(() => {
    onViewerStateChange({ search: searchState, viewMode: 'preview' });
  }, [onViewerStateChange, searchState]);

  useEffect(() => {
    const handle: ViewerHandle = {
      search: {
        clear: () => {
          setQuery('');
          setCurrentHitIndex(0);
        },
        getState: () => searchState,
        next: () => setCurrentHitIndex((value) => (hits.length > 0 ? (value + 1) % hits.length : 0)),
        prev: () =>
          setCurrentHitIndex((value) => (hits.length > 0 ? (value - 1 + hits.length) % hits.length : 0)),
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
      virtuosoRef.current?.scrollToIndex({ align: 'center', index });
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
        options={{ language: 'json', showLineNumbers: true }}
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
    selectedNode?.recordIndex === currentPage ? currentNodes[selectedNode.nodeId] : undefined;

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
        if (event.key === 'Escape' && selectedNode) {
          event.stopPropagation();
          clearSelection();
        }
      }}
      onClick={(event) => {
        if (
          emitSelection &&
          !(event.target as Element).closest('[data-json-selection-target]') &&
          !(event.target as Element).closest(`.${prefixCls}-json__toggle`) &&
          !(event.target as Element).closest(`.${prefixCls}-json__pager`)
        ) {
          clearSelection();
        }
      }}
    >
      {admission.mode === 'partial' && (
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
            onClick={() => setCurrentPage((page) => Math.min(records.length - 1, page + 1))}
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
            const defaultsToCollapsed = node.role === 'open' && node.depth >= defaultExpandDepth;
            const collapsed =
              interaction.collapsed.has(node.id) ||
              (defaultsToCollapsed && !interaction.expanded.has(node.id));
            const selectionNode = node.role === 'close' ? currentNodes[node.parent] : node;
            if (!selectionNode) return null;
            const nodePathSegments = getJsonNodePathSegments(currentNodes, selectionNode);
            const pathSegments = jsonl ? [currentPage, ...nodePathSegments] : nodePathSegments;
            const selectionKey =
              selectionNode.key ?? (jsonl && selectionNode.parent < 0 ? currentPage : null);
            return (
              <JsonTreeRow
                collapsed={collapsed}
                current={currentHit?.recordIndex === currentPage && currentHit.nodeId === node.id}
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
                  node.valueOffset < selectedRoot.valueOffset + selectedRoot.valueLength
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
  if (props.viewMode === 'source') {
    return (
      <CodeViewer
        {...props}
        emitSelection={props.emitSelection}
        options={{ language: 'json', showLineNumbers: true }}
      />
    );
  }
  return <JsonTreePreview {...props} />;
};

export const createJsonViewerComponent = (
  defaultExpandDepth: number,
  emitSelection?: (selection: FileViewerSelection | null) => void,
  options: Pick<JsonAdapterOptions, 'wrap' | 'stringPreviewLength'> = {},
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
