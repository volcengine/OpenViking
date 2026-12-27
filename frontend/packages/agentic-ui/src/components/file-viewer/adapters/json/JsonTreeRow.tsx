/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Button } from '@arco-design/web-react';
import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import type { ContentRendererProps } from '../../core/types';
import type { FlatNode } from './model';
import type { JsonStringFragmentSelectionPayload } from './types';
import { useConfig } from '../../../config-provider';
import { highlightText, toLodashPath } from './json-row-content';
import { JsonTreeValue } from './JsonTreeValue';
export interface JsonRowProps {
  collapsed: boolean;
  current: boolean;
  node: FlatNode;
  pathSegments: readonly (string | number)[];
  selectionKey: string | number | null;
  onSelect: (
    node: FlatNode,
    selectionKey: string | number,
    target: 'key' | 'value',
    element: HTMLElement,
    fragment?: Pick<JsonStringFragmentSelectionPayload, 'fragment' | 'range'>,
    selectionRects?: readonly DOMRectReadOnly[],
  ) => void;
  onToggle: (node: FlatNode) => void;
  query: string;
  selectable: boolean;
  selected: boolean;
  stringExpanded: boolean;
  stringPreviewLength?: number;
  onToggleString: (node: FlatNode) => void;
  locale: ContentRendererProps['locale'];
}
export function JsonTreeRow(props: JsonRowProps) {
  const {
    current,
    selected,
    selectable,
    selectionKey,
    node,
    pathSegments,
    onToggle,
    query,
    onSelect,
    collapsed,
    locale,
  } = props;
  const prefixCls = useConfig().getPrefixCls('file-viewer');
  const isContainer = node.kind === 'object' || node.kind === 'array';
  const canSelect = selectable && selectionKey !== null;
  return (
    <div
      className={clsx(`${prefixCls}-json__row`, {
        'is-current': current,
        'is-selectable': canSelect,
        'is-selected': selected,
      })}
      data-json-path={canSelect ? toLodashPath(pathSegments) : undefined}
    >
      <span className={`${prefixCls}-json__gutter`} aria-hidden="true">
        {node.line}
      </span>
      <span className={`${prefixCls}-json__main`} style={{ paddingLeft: node.depth * 18 }}>
        {isContainer && node.role === 'open' ? (
          <Button
            className={clsx(`${prefixCls}-json__toggle`, {
              'is-collapsed': collapsed,
            })}
            htmlType="button"
            icon={<ChevronRight size={14} aria-hidden="true" />}
            iconOnly
            shape="circle"
            size="mini"
            type="text"
            aria-label={
              locale === 'zh-CN'
                ? '切换 JSON 节点 ' + toLodashPath(pathSegments)
                : 'Toggle JSON node ' + toLodashPath(pathSegments)
            }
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
                  onSelect(node, selectionKey, 'key', event.currentTarget);
                }}
              >
                {highlightText(node.keyPreview, query, prefixCls)}
              </button>
            ) : (
              <span className="token property">{highlightText(node.keyPreview, query, prefixCls)}</span>
            )}
            <span className="token punctuation">: </span>
          </>
        )}
        <JsonTreeValue {...props} prefixCls={prefixCls} />
      </span>
    </div>
  );
}
