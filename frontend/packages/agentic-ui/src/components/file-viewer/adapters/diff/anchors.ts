/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { FileViewerAnnotation } from "../../core/types";
import { createRangeFromOffsets } from "../../shared/domText";
import {
  entryLines,
  type DiffEntry,
  type DiffLine,
  type PreparedDiffDocument,
  type SourceSpan,
} from "./model";
import type { DiffAnchor, DiffSelectionPayload, DiffTextRange } from "./types";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object";
const integer = (value: unknown, minimum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
const position = (value: unknown): value is { line: number; column: number } =>
  record(value) && integer(value.line, 1) && integer(value.column, 0);
const textRange = (value: unknown): value is DiffTextRange =>
  record(value) &&
  (value.side === "old" || value.side === "new") &&
  position(value.start) &&
  position(value.end) &&
  (value.start.line < value.end.line ||
    (value.start.line === value.end.line &&
      value.start.column < value.end.column));

export const isDiffAnchor = (value: unknown): value is DiffAnchor => {
  if (!record(value) || typeof value.revision !== "string") return false;
  if (value.kind === "source")
    return (
      integer(value.start, 0) &&
      integer(value.end, 0) &&
      value.start < value.end
    );
  if (!integer(value.partIndex, 0) || !integer(value.entryIndex, 0))
    return false;
  if (value.kind === "ranges")
    return (
      Array.isArray(value.ranges) &&
      value.ranges.length === 2 &&
      textRange(value.ranges[0]) &&
      textRange(value.ranges[1]) &&
      value.ranges[0].side === "old" &&
      value.ranges[1].side === "new"
    );
  if (value.kind === "patch")
    return (
      integer(value.start, 0) &&
      integer(value.end, 0) &&
      value.start < value.end
    );
  if (!["old", "new"].includes(String(value.side))) return false;
  if (value.kind === "lines")
    return (
      integer(value.startLine, 1) &&
      integer(value.endLine, 1) &&
      value.startLine <= value.endLine
    );
  return value.kind === "text" && textRange(value);
};

export interface CodeSlice {
  line: DiffLine;
  start: number;
  end: number;
  /** 未指定时可投影到任一侧（例如单栏混合选区）。 */
  side?: "old" | "new";
}
export type ResolvedDiffAnchor =
  | {
      kind: "source";
      anchor: Extract<DiffAnchor, { kind: "source" }>;
      text: string;
    }
  | {
      kind: "code";
      anchor: Exclude<DiffAnchor, { kind: "source" }>;
      entry: DiffEntry;
      slices: CodeSlice[];
      text: string;
      segments?: DiffSelectionPayload["segments"];
    };

/** 坐标验证独立于 DOM，拒绝跨缺失上下文或旧修订的锚点。 */
export const resolveDiffAnchor = (
  document: PreparedDiffDocument,
  value: unknown,
): ResolvedDiffAnchor | null => {
  if (!isDiffAnchor(value) || value.revision !== document.revision) return null;
  if (value.kind === "source")
    return value.end <= document.rawText.length
      ? {
          kind: "source",
          anchor: value,
          text: document.rawText.slice(value.start, value.end),
        }
      : null;
  const entry = document.entries.find(
    (item) =>
      item.partIndex === value.partIndex &&
      item.entryIndex === value.entryIndex,
  );
  if (!entry || entry.kind !== "text") return null;
  if (value.kind === "ranges") {
    const segments = value.ranges.map((range) =>
      resolveDiffAnchor(document, {
        ...range,
        kind: "text",
        revision: value.revision,
        partIndex: value.partIndex,
        entryIndex: value.entryIndex,
      }),
    );
    const old = segments[0];
    const next = segments[1];
    if (old?.kind !== "code" || next?.kind !== "code") return null;
    return {
      kind: "code",
      anchor: value,
      entry,
      slices: [...old.slices, ...next.slices],
      text: `${old.text}\n${next.text}`,
      segments: [
        { side: "old", text: old.text },
        { side: "new", text: next.text },
      ],
    };
  }
  let slices: CodeSlice[];
  if (value.kind === "patch") {
    const hunk = entry.hunks.find(
      (item) =>
        item.sourceSpan.start <= value.start &&
        value.end <= item.sourceSpan.end,
    );
    if (!hunk) return null;
    const first = hunk.lines.findIndex(
      (line) =>
        line.patchSpan.start <= value.start &&
        value.start <= line.patchSpan.end,
    );
    const last = hunk.lines.findIndex(
      (line) =>
        line.patchSpan.start <= value.end && value.end <= line.patchSpan.end,
    );
    if (first < 0 || last < first) return null;
    slices = hunk.lines.slice(first, last + 1).map((line, index) => ({
      line,
      start: index === 0 ? value.start - line.patchSpan.start : 0,
      end:
        index === last - first
          ? value.end - line.patchSpan.start
          : line.text.length,
    }));
  } else {
    const start = value.kind === "lines" ? value.startLine : value.start.line;
    const end = value.kind === "lines" ? value.endLine : value.end.line;
    const lines = entryLines(entry).filter((line) => {
      const number = value.side === "old" ? line.oldLine : line.newLine;
      return number !== undefined && number >= start && number <= end;
    });
    if (
      lines.length !== end - start + 1 ||
      !lines.every(
        (line, index) =>
          (value.side === "old" ? line.oldLine : line.newLine) ===
          start + index,
      )
    )
      return null;
    slices = lines.map((line, index) => ({
      line,
      side: value.side,
      start: value.kind === "text" && index === 0 ? value.start.column : 0,
      end:
        value.kind === "text" && index === lines.length - 1
          ? value.end.column
          : line.text.length,
    }));
  }
  if (
    slices.some(
      (slice) =>
        slice.start > slice.end ||
        slice.start > slice.line.text.length ||
        slice.end > slice.line.text.length,
    )
  )
    return null;
  return {
    kind: "code",
    anchor: value,
    entry,
    slices,
    text: slices
      .map((slice) => slice.line.text.slice(slice.start, slice.end))
      .join("\n"),
  };
};

export const containsSourceAnchor = (
  span: SourceSpan,
  anchor: Extract<DiffAnchor, { kind: "source" }>,
) => span.start <= anchor.start && anchor.end <= span.end;

export const indexCodeSlices = (slices: readonly CodeSlice[]) => {
  const index = new Map<string, CodeSlice[]>();
  for (const slice of slices) {
    const group = index.get(slice.line.id) ?? [];
    group.push(slice);
    index.set(slice.line.id, group);
  }
  return index;
};

/** 同一上下文行在单栏中合并重叠区间，在双栏中保留各侧的精确范围。 */
export const codeSliceRanges = (
  slices: readonly CodeSlice[],
  side: string | undefined,
) => {
  const matching = slices
    .filter(
      (slice) =>
        (!slice.side || side === "both" || slice.side === side) &&
        slice.start < slice.end,
    )
    .sort((a, b) => a.start - b.start);
  const ranges: { start: number; end: number }[] = [];
  for (const slice of matching) {
    const previous = ranges.at(-1);
    if (previous && slice.start <= previous.end)
      previous.end = Math.max(previous.end, slice.end);
    else ranges.push({ start: slice.start, end: slice.end });
  }
  return ranges;
};

export const resolveDiffAnnotationRanges = (
  document: PreparedDiffDocument,
  root: HTMLElement,
  annotation: FileViewerAnnotation,
): readonly Range[] => {
  const resolved = resolveDiffAnchor(document, annotation.anchor);
  if (!resolved) return [];
  const ranges: Range[] = [];
  if (resolved.kind === "source") {
    const blocks = Array.from(
      root.querySelectorAll<HTMLElement>("[data-diff-source-root]"),
    );
    for (const block of blocks) {
      const span = {
        start: Number(block.dataset.sourceStart),
        end: Number(block.dataset.sourceEnd),
      };
      if (!containsSourceAnchor(span, resolved.anchor)) continue;
      for (const cell of Array.from(
        block.querySelectorAll<HTMLElement>("[data-diff-text]"),
      )) {
        const start = Number(cell.dataset.sourceStart);
        const length = cell.textContent?.length ?? 0;
        const from = Math.max(0, resolved.anchor.start - start);
        const to = Math.min(length, resolved.anchor.end - start);
        if (from < to) {
          const range = createRangeFromOffsets(cell, from, to);
          if (range) ranges.push(range);
        }
      }
    }
  } else {
    const slices = indexCodeSlices(resolved.slices);
    for (const cell of Array.from(
      root.querySelectorAll<HTMLElement>("[data-diff-text][data-line-id]"),
    )) {
      for (const slice of codeSliceRanges(
        slices.get(cell.dataset.lineId ?? "") ?? [],
        cell.dataset.diffSide,
      )) {
        const range = createRangeFromOffsets(cell, slice.start, slice.end);
        if (range) ranges.push(range);
      }
    }
  }
  return ranges;
};
