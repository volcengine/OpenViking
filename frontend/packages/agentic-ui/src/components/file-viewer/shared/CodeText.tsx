/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import clsx from "clsx";
import type { CSSProperties, ReactNode } from "react";
import type { TokenSegment } from "./code-tokens";

export interface CodeDecoration {
  start: number;
  end: number;
  className?: string;
  style?: CSSProperties;
}

interface Props {
  text: string;
  segments?: readonly TokenSegment[];
  decorations?: readonly CodeDecoration[];
  emptyPlaceholder?: string;
}

/** 只渲染代码文本；装饰与语法均使用同一个 UTF-16 坐标系。 */
export const CodeText = ({
  text,
  segments,
  decorations = [],
  emptyPlaceholder = "",
}: Props) => {
  let offset = 0;
  const tokens = segments ?? [{ text: text || emptyPlaceholder, types: [] }];
  return tokens.map((segment, index) => {
    const start = offset;
    const end = start + segment.text.length;
    offset = end;
    const ranges = decorations.filter(
      (range) => range.start < end && range.end > start,
    );
    const boundaries = [
      ...new Set([
        start,
        end,
        ...ranges.flatMap((range) => [
          Math.max(start, range.start),
          Math.min(end, range.end),
        ]),
      ]),
    ].sort((left, right) => left - right);
    const content: ReactNode[] = [];
    for (let part = 0; part < boundaries.length - 1; part++) {
      const from = boundaries[part];
      const to = boundaries[part + 1];
      const active = ranges.filter(
        (range) => range.start < to && range.end > from,
      );
      const value = segment.text.slice(from - start, to - start);
      content.push(
        active.length ? (
          <mark
            className={clsx(active.map((range) => range.className))}
            key={from}
            style={Object.assign({}, ...active.map((range) => range.style))}
          >
            {value}
          </mark>
        ) : (
          value
        ),
      );
    }
    return (
      <span
        className={clsx(segment.types.length > 0 && "token", segment.types)}
        key={index}
      >
        {content.length ? content : segment.text}
      </span>
    );
  });
};
