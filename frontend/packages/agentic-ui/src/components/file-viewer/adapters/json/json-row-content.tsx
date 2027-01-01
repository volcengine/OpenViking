/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ReactNode } from 'react';
const SIMPLE_LODASH_KEY = /^[A-Za-z_$][\w$]*$/;

export const toLodashPath = (segments: readonly (string | number)[]): string =>
  segments
    .map((segment, index) => {
      if (typeof segment === 'number') return `[${segment}]`;
      if (SIMPLE_LODASH_KEY.test(segment)) {
        return index === 0 ? segment : `.${segment}`;
      }
      return `[${JSON.stringify(segment)}]`;
    })
    .join('');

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
    if (raw[rawOffset] === '\\') {
      tokenLength =
        raw[rawOffset + 1] === 'u' && /^[\da-f]{4}$/i.test(raw.slice(rawOffset + 2, rawOffset + 6)) ? 6 : 2;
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

export const getStringSelection = (
  element: HTMLElement,
  raw: string,
  value: string,
): JsonStringDomSelection | undefined => {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return undefined;
  }
  const domRange = selection.getRangeAt(0);
  if (!element.contains(domRange.startContainer) || !element.contains(domRange.endContainer)) {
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
  if (start === undefined || end === undefined || end <= start) return undefined;
  const fragment = value.slice(start, end);
  return {
    fragment,
    full: start === 0 && end === value.length,
    range: { end, start },
    rects: getSelectionRects(domRange),
  };
};

export const highlightText = (text: string, query: string, prefixCls: string): ReactNode => {
  if (!query) return text;
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  const start = lower.indexOf(needle);
  if (start < 0) return text;
  return (
    <>
      {text.slice(0, start)}
      <mark className={`${prefixCls}-json__hit`}>{text.slice(start, start + query.length)}</mark>
      {text.slice(start + query.length)}
    </>
  );
};

export const getStringPreview = (raw: string, limit: number): string => {
  let end = 0;
  // 保留原文转义和 Unicode 字符边界，使折叠后的拖选仍能映射到完整值。
  while (end < raw.length) {
    let size =
      raw[end] === '\\' ? (raw[end + 1] === 'u' ? 6 : 2) : (raw.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
    if (
      size === 6 &&
      /^\\u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}$/.test(raw.slice(end, end + 12))
    ) {
      size = 12;
    }
    if (end + size > limit) break;
    end += size;
  }
  return raw.slice(0, end);
};
