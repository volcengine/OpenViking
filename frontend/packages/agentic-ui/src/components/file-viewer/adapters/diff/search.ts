/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { DIFF_LIMITS } from "./limits.config";
import {
  entryLines,
  sourceLinesInSpan,
  type PreparedDiffDocument,
} from "./model";

export interface DiffSearchMatch {
  id: string;
  entryId?: string;
  lineId?: string;
  side?: "old" | "new";
  sourceStart?: number;
  start: number;
  end: number;
}

export const searchDiff = (document: PreparedDiffDocument, query: string) => {
  const matches: DiffSearchMatch[] = [];
  if (!query) return { matches, partial: false };
  const expression = new RegExp(
    query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "giu",
  );
  let limited = false;
  const scan = (
    text: string,
    target: Omit<DiffSearchMatch, "id" | "start" | "end">,
  ) => {
    expression.lastIndex = 0;
    for (
      let result = expression.exec(text);
      result;
      result = expression.exec(text)
    ) {
      if (matches.length >= DIFF_LIMITS.searchResults) {
        limited = true;
        return;
      }
      matches.push({
        ...target,
        id: `${target.lineId ?? target.sourceStart}:${result.index}`,
        start: result.index,
        end: result.index + result[0].length,
      });
    }
  };
  for (const entry of document.entries) {
    if (entry.kind === "text") {
      for (const line of entryLines(entry)) {
        scan(line.text, {
          entryId: entry.id,
          lineId: line.id,
          side: line.kind === "delete" ? "old" : "new",
        });
        if (limited) break;
      }
    } else if (["source-only", "combined"].includes(entry.kind)) {
      for (const line of sourceLinesInSpan(document, entry.sourceSpan)) {
        scan(line.text, { entryId: entry.id, sourceStart: line.start });
        if (limited) break;
      }
    }
    if (limited) break;
  }
  return {
    matches,
    partial:
      limited || document.entries.some((entry) => entry.kind === "binary"),
  };
};
