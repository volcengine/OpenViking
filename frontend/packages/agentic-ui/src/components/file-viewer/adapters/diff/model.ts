/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { TokenSegment } from "../../shared/code-tokens";

export interface SourceSpan {
  start: number;
  end: number;
}
export interface SourceLine extends SourceSpan {
  text: string;
  number: number;
  fullEnd: number;
}
export interface DiffPart {
  index: number;
  title?: string;
  sourceSpan: SourceSpan;
}
export interface DiffLine {
  id: string;
  kind: "context" | "delete" | "insert";
  text: string;
  oldLine?: number;
  newLine?: number;
  patchSpan: SourceSpan;
  noNewlineAtEnd?: boolean;
}
export interface DiffHunk {
  id: string;
  header: string;
  sourceSpan: SourceSpan;
  oldStart: number;
  newStart: number;
  oldLines: number;
  newLines: number;
  lines: readonly DiffLine[];
}
export type DiffDiagnostic =
  | "invalid"
  | "unsupported"
  | "binary"
  | "combined"
  | "mail";
export interface DiffEntry {
  id: string;
  partIndex: number;
  entryIndex: number;
  oldPath?: string;
  newPath?: string;
  kind: "text" | "metadata" | "binary" | "combined" | "source-only";
  status: "added" | "deleted" | "renamed" | "copied" | "mode" | "modified";
  oldMode?: string;
  newMode?: string;
  sourceSpan: SourceSpan;
  rawHeaders: readonly string[];
  hunks: readonly DiffHunk[];
  additions?: number;
  deletions?: number;
  diagnostic?: DiffDiagnostic;
}
export interface IntralineRange {
  start: number;
  end: number;
}
export interface EntryPresentation {
  oldTokens: Map<string, readonly TokenSegment[]>;
  newTokens: Map<string, readonly TokenSegment[]>;
  edits: Map<string, readonly IntralineRange[]>;
  skipped: boolean;
}
export interface PreparedDiffDocument {
  revision: string;
  rawText: string;
  sourceLines: readonly SourceLine[];
  parts: readonly DiffPart[];
  entries: readonly DiffEntry[];
  presentations: Map<string, EntryPresentation>;
}

export const entryLines = (entry: DiffEntry) =>
  entry.hunks.flatMap((hunk) => hunk.lines);

/** 一对一替换控制字符，保持 UTF-16 坐标；复制仍从模型取原文。 */
export const displayCodeText = (text: string) =>
  text.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, (character) =>
    character === "\r"
      ? "␍"
      : character === "\t" || character === "\n"
        ? character
        : "�",
  );

const sourceLineLowerBound = (lines: readonly SourceLine[], offset: number) => {
  let start = 0;
  let end = lines.length;
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2);
    if (lines[middle].start < offset) start = middle + 1;
    else end = middle;
  }
  return start;
};

export const sourceLinesInSpan = (
  document: PreparedDiffDocument,
  span: SourceSpan,
) => {
  // 原文行按全局 UTF-16 起点递增；每个条目只复制自己的范围。
  const lines = document.sourceLines;
  return lines.slice(
    sourceLineLowerBound(lines, span.start),
    sourceLineLowerBound(lines, span.end),
  );
};
