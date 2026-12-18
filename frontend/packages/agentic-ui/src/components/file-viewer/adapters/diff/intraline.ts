/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { diffChars } from "diff/lib/diff/character.js";
import { diffWordsWithSpace } from "diff/lib/diff/word.js";
import { DIFF_LIMITS } from "./limits.config";
import type { DiffLine, IntralineRange } from "./model";
import type { DiffAdapterOptions } from "./types";

type Changes = NonNullable<ReturnType<typeof diffChars>>;
const budget = {
  timeout: DIFF_LIMITS.timeoutMs,
  maxEditLength: DIFF_LIMITS.editLength,
};

const refineWords = (changes: Changes): Changes => {
  const result: Changes = [];
  const started = Date.now();
  for (let index = 0; index < changes.length; ) {
    const item = changes[index];
    if (!item.added && !item.removed) {
      result.push(item);
      index++;
      continue;
    }
    const run: Changes = [];
    while (
      index < changes.length &&
      (changes[index].added || changes[index].removed)
    )
      run.push(changes[index++]);
    const oldText = run
      .filter((part) => !part.added)
      .map((part) => part.value)
      .join("");
    const newText = run
      .filter((part) => !part.removed)
      .map((part) => part.value)
      .join("");
    const canRefine =
      oldText &&
      newText &&
      oldText.length + newText.length <= DIFF_LIMITS.refineUnits &&
      Date.now() - started < DIFF_LIMITS.timeoutMs;
    result.push(
      ...(canRefine ? (diffChars(oldText, newText, budget) ?? run) : run),
    );
  }
  return result;
};

const project = (
  changes: Changes,
  lines: readonly DiffLine[],
  side: "old" | "new",
  result: Map<string, IntralineRange[]>,
) => {
  let offset = 0;
  const spans = lines.map((line) => {
    const start = offset;
    offset += line.text.length + 1;
    return { line, start, end: start + line.text.length };
  });
  let cursor = 0;
  for (const change of changes) {
    if ((side === "old" && change.added) || (side === "new" && change.removed))
      continue;
    const end = cursor + change.value.length;
    if (change.added || change.removed) {
      for (const span of spans) {
        const start = Math.max(cursor, span.start);
        const stop = Math.min(end, span.end);
        if (start < stop) {
          const ranges = result.get(span.line.id) ?? [];
          ranges.push({ start: start - span.start, end: stop - span.start });
          result.set(span.line.id, ranges);
        }
      }
    }
    cursor = end;
  }
};

export const calculateIntraline = (
  lines: readonly DiffLine[],
  mode: DiffAdapterOptions["intraline"],
) => {
  const edits = new Map<string, IntralineRange[]>();
  if (mode === false) return { edits, skipped: false };
  let skipped = false;
  const started = Date.now();
  for (let index = 0; index < lines.length; ) {
    if (lines[index].kind === "context") {
      index++;
      continue;
    }
    if (Date.now() - started >= DIFF_LIMITS.taskBudgetMs) {
      skipped = true;
      break;
    }
    const block: DiffLine[] = [];
    while (index < lines.length && lines[index].kind !== "context")
      block.push(lines[index++]);
    const oldLines = block.filter((line) => line.kind === "delete");
    const newLines = block.filter((line) => line.kind === "insert");
    if (!oldLines.length || !newLines.length) continue;
    const oldText = oldLines.map((line) => line.text).join("\n");
    const newText = newLines.map((line) => line.text).join("\n");
    if (
      oldLines.length > DIFF_LIMITS.intralineLines ||
      newLines.length > DIFF_LIMITS.intralineLines ||
      oldText.length + newText.length > DIFF_LIMITS.intralineUnits
    ) {
      skipped = true;
      continue;
    }
    const changes =
      mode === "character"
        ? diffChars(oldText, newText, budget)
        : diffWordsWithSpace(oldText, newText, budget);
    if (!changes) {
      skipped = true;
      continue;
    }
    const refined = mode === "character" ? changes : refineWords(changes);
    project(refined, oldLines, "old", edits);
    project(refined, newLines, "new", edits);
  }
  return { edits, skipped };
};
