/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useRef, type MouseEvent, type PointerEvent } from 'react';
import clsx from 'clsx';
import { ChevronUp, Ellipsis } from 'lucide-react';
import type { JsonRowProps } from './JsonTreeRow';
import { getStringPreview, getStringSelection, highlightText } from './json-row-content';

export function JsonTreeValue({
  node,
  query,
  collapsed,
  locale,
  selectionKey,
  selectable,
  onSelect,
  onToggleString,
  stringExpanded,
  stringPreviewLength,
  prefixCls,
}: JsonRowProps & { prefixCls: string }) {
  const open = node.kind === 'array' ? '[' : '{';
  const close = node.kind === 'array' ? ']' : '}';
  const summary = node.kind === 'array' ? `[…] ${node.childCount} items` : `{…} ${node.childCount} keys`;
  const canSelect = selectable && selectionKey !== null;
  const rawString = node.kind === 'string' && node.valuePreview ? node.valuePreview.slice(1, -1) : undefined;
  const stringValue =
    node.kind === 'string' && node.valuePreview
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
    Boolean(query) && Boolean(node.valuePreview?.toLowerCase().includes(query.toLowerCase()));
  const stringCollapsed = canCollapseString && !stringExpanded && !searchRevealsString;
  const preview = stringCollapsed
    ? getStringPreview(rawString ?? '', stringPreviewLength)
    : (rawString ?? '');

  const stringToggleLabel =
    locale === 'zh-CN'
      ? stringCollapsed
        ? '展开完整字符串'
        : '收起字符串'
      : stringCollapsed
        ? 'Expand string'
        : 'Collapse string';

  const renderValue = () => {
    if (node.kind === 'error') {
      return <span className={`${prefixCls}-json__error`}>{node.valuePreview}</span>;
    }
    if (node.role === 'open') {
      return collapsed ? summary : open;
    }
    if (node.role === 'close') return close;
    if (node.kind === 'string' && stringValue !== undefined) {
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
    return highlightText(node.valuePreview ?? '', query, prefixCls);
  };

  const selectValue = (event: MouseEvent<HTMLSpanElement>) => {
    if (!canSelect || stringValue === undefined) {
      if (canSelect) {
        onSelect(node, selectionKey, 'value', event.currentTarget);
      }
      return;
    }
    const content = event.currentTarget.querySelector<HTMLElement>(`.${prefixCls}-json__string-content`);
    const fragment =
      content && rawString !== undefined ? getStringSelection(content, rawString, stringValue) : undefined;
    if (fragment) {
      onSelect(
        node,
        selectionKey,
        'value',
        event.currentTarget,
        fragment.full ? undefined : { fragment: fragment.fragment, range: fragment.range },
        fragment.rects,
      );
      return;
    }
    const pointer = pointerStart.current;
    if (pointer && (Math.abs(event.clientX - pointer.x) > 3 || Math.abs(event.clientY - pointer.y) > 3)) {
      return;
    }
    onSelect(node, selectionKey, 'value', event.currentTarget);
  };

  return (
    <span
      className={clsx(`${prefixCls}-json__value-group`, {
        'is-string': node.kind === 'string',
      })}
    >
      <span
        className={clsx(`${prefixCls}-json__value token`, node.kind, {
          'is-selectable': canSelect,
        })}
        data-json-selection-target={canSelect ? 'value' : undefined}
        role={canSelect ? 'button' : undefined}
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
          if (canSelect && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            onSelect(node, selectionKey, 'value', event.currentTarget);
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
  );
}
