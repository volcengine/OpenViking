/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { parsePatch } from "diff/lib/patch/parse.js";
import type { ResolvedContent } from "../../core/resource";
import type { PrepareContext } from "../../core/types";
import { decodeTextBytes, detectTextEncoding } from "../../shared/encoding";
import { highlightCode } from "../../shared/code-tokens";
import { getLanguageFromFileName } from "../../shared/code-languages";
import { ensurePrismLanguage } from "../../shared/prismLanguages";
import { DIFF_LIMITS } from "./limits.config";
import { calculateIntraline } from "./intraline";
import { HUNK_HEADER, scanEnvelope, scanSourceLines } from "./parse-envelope";
import { computeDiffRevision } from "./revision";
import type { DiffAdapterOptions } from "./types";
import { displayCodeText } from "./model";
import type {
  DiffEntry,
  DiffHunk,
  DiffLine,
  EntryPresentation,
  PreparedDiffDocument,
  SourceLine,
  SourceSpan,
} from "./model";

class InvalidPatchError extends Error {}

const pathForSide = (
  path: string | undefined,
  git: boolean,
  side: "a" | "b",
) => {
  if (!path || path === "/dev/null") return undefined;
  return git && path.startsWith(`${side}/`) ? path.slice(2) : path;
};

const parseEntry = (
  rawText: string,
  sourceLines: readonly SourceLine[],
  start: number,
  end: number,
  revision: string,
  partIndex: number,
  entryIndex: number,
  unsupportedMail: boolean,
): DiffEntry => {
  const physical = sourceLines.slice(start, end);
  const sourceSpan: SourceSpan = {
    start: physical[0]?.start ?? 0,
    end: physical.at(-1)?.fullEnd ?? 0,
  };
  const text = rawText.slice(sourceSpan.start, sourceSpan.end);
  const id = `${revision}/${partIndex}/${entryIndex}`;
  const base: DiffEntry = {
    id,
    partIndex,
    entryIndex,
    kind: "source-only",
    status: "modified",
    sourceSpan,
    rawHeaders: [],
    hunks: [],
    diagnostic: "unsupported",
  };
  if (unsupportedMail) return { ...base, diagnostic: "mail" };
  if (/^(?:diff --(?:cc|combined) |@@@)/m.test(text)) {
    const path = /^diff --(?:cc|combined) (.+)/m.exec(text)?.[1]?.trim();
    return { ...base, newPath: path, kind: "combined", diagnostic: "combined" };
  }
  const binary = /^(?:GIT binary patch|Binary files .+ differ)\r?$/m.test(text);
  try {
    const parsed = parsePatch(text);
    if (parsed.length !== 1) return { ...base, diagnostic: "invalid" };
    const file = parsed[0];
    const headerPositions: number[] = [];
    const headers = physical.filter((line, index) => {
      if (!HUNK_HEADER.test(line.text)) return false;
      headerPositions.push(index);
      return true;
    });
    if (headers.length !== file.hunks.length)
      throw new InvalidPatchError("Invalid hunk header");
    for (const header of headers) {
      const fields = HUNK_HEADER.exec(header.text)!;
      const values = [
        Number(fields[1]),
        Number(fields[2] ?? 1),
        Number(fields[3]),
        Number(fields[4] ?? 1),
      ];
      if (
        !values.every(Number.isSafeInteger) ||
        values.some((value) => value < 0) ||
        (values[1] > 0 && values[0] < 1) ||
        (values[3] > 0 && values[2] < 1)
      )
        throw new InvalidPatchError("Invalid hunk coordinates");
    }
    let oldEnd = 0;
    let newEnd = 0;
    const hunks: DiffHunk[] = file.hunks.map((hunk, hunkIndex) => {
      if (
        ![
          hunk.oldStart,
          hunk.newStart,
          hunk.oldLines,
          hunk.newLines,
          hunk.oldStart + hunk.oldLines,
          hunk.newStart + hunk.newLines,
        ].every(Number.isSafeInteger) ||
        hunk.oldStart < oldEnd ||
        hunk.newStart < newEnd ||
        hunk.oldLines < 0 ||
        hunk.newLines < 0
      )
        throw new InvalidPatchError("Overlapping or unsafe hunk");
      oldEnd = hunk.oldStart + hunk.oldLines;
      newEnd = hunk.newStart + hunk.newLines;
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      let physicalIndex = headerPositions[hunkIndex] + 1;
      const lines: DiffLine[] = [];
      for (const value of hunk.lines) {
        const source = physical[physicalIndex++];
        if (!source || value !== source.text)
          throw new Error("Patch source mapping failed");
        if (value.startsWith("\\")) {
          if (!lines.length)
            throw new InvalidPatchError("EOF marker has no line");
          lines[lines.length - 1].noNewlineAtEnd = true;
          continue;
        }
        const operation = value[0] ?? " ";
        if (![" ", "+", "-"].includes(operation))
          throw new InvalidPatchError("Invalid hunk operation");
        lines.push({
          id: `${id}/h${hunkIndex}/l${lines.length}`,
          kind:
            operation === "+"
              ? "insert"
              : operation === "-"
                ? "delete"
                : "context",
          text: value.length ? value.slice(1) : "",
          oldLine: operation === "+" ? undefined : oldLine++,
          newLine: operation === "-" ? undefined : newLine++,
          patchSpan: {
            start: source.start + (value.length ? 1 : 0),
            end: source.end,
          },
        });
      }
      if (oldLine !== oldEnd || newLine !== newEnd)
        throw new InvalidPatchError("Hunk body count mismatch");
      return {
        id: `${id}/h${hunkIndex}`,
        header: headers[hunkIndex].text,
        sourceSpan: {
          start: headers[hunkIndex].start,
          end:
            physical[physicalIndex - 1]?.fullEnd ?? headers[hunkIndex].fullEnd,
        },
        oldStart: hunk.oldStart,
        newStart: hunk.newStart,
        oldLines: hunk.oldLines,
        newLines: hunk.newLines,
        lines,
      };
    });
    const metadata =
      file.isCreate ||
      file.isDelete ||
      file.isRename ||
      file.isCopy ||
      (file.oldMode && file.newMode && file.oldMode !== file.newMode);
    if (!hunks.length && !metadata && !binary) return base;
    const status =
      file.isCreate || file.oldFileName === "/dev/null"
        ? "added"
        : file.isDelete || file.newFileName === "/dev/null"
          ? "deleted"
          : file.isRename
            ? "renamed"
            : file.isCopy
              ? "copied"
              : !hunks.length && file.oldMode !== file.newMode
                ? "mode"
                : "modified";
    const firstHeader = headers[0]?.start ?? sourceSpan.end;
    return {
      ...base,
      kind: binary ? "binary" : hunks.length ? "text" : "metadata",
      diagnostic: binary ? "binary" : undefined,
      status,
      oldPath: file.isCreate
        ? undefined
        : pathForSide(file.oldFileName, !!file.isGit, "a"),
      newPath: file.isDelete
        ? undefined
        : pathForSide(file.newFileName, !!file.isGit, "b"),
      oldMode: file.oldMode,
      newMode: file.newMode,
      rawHeaders: physical
        .filter((line) => line.start < firstHeader)
        .map((line) => line.text),
      hunks,
      additions: binary
        ? undefined
        : hunks.reduce(
            (count, hunk) =>
              count +
              hunk.lines.filter((line) => line.kind === "insert").length,
            0,
          ),
      deletions: binary
        ? undefined
        : hunks.reduce(
            (count, hunk) =>
              count +
              hunk.lines.filter((line) => line.kind === "delete").length,
            0,
          ),
    };
  } catch (cause) {
    if (
      !(cause instanceof InvalidPatchError) &&
      !(
        cause instanceof Error &&
        /^(?:Hunk |Added line count|Removed line count|Missing )/.test(
          cause.message,
        )
      )
    )
      throw cause;
    return {
      ...base,
      kind: binary ? "binary" : "source-only",
      diagnostic: binary ? "binary" : "invalid",
    };
  }
};

export const parseDiffDocument = async (
  rawText: string,
  signal?: AbortSignal,
): Promise<PreparedDiffDocument> => {
  signal?.throwIfAborted();
  const sourceLines = scanSourceLines(rawText);
  const envelopes = rawText ? scanEnvelope(sourceLines, rawText.length) : [];
  const revision = await computeDiffRevision(rawText);
  signal?.throwIfAborted();
  const entries: DiffEntry[] = [];
  let yieldedAt = Date.now();
  for (const envelope of envelopes) {
    for (const [index, span] of envelope.entries.entries()) {
      signal?.throwIfAborted();
      entries.push(
        parseEntry(
          rawText,
          sourceLines,
          span.startLine,
          span.endLine,
          revision,
          envelope.part.index,
          index,
          envelope.unsupportedMail,
        ),
      );
      if (Date.now() - yieldedAt >= DIFF_LIMITS.taskBudgetMs) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        yieldedAt = Date.now();
      }
    }
  }
  signal?.throwIfAborted();
  return {
    revision,
    rawText,
    sourceLines,
    parts: envelopes.map((envelope) => envelope.part),
    entries,
    presentations: new Map(),
  };
};

export const entryPresentationKey = (
  entry: DiffEntry,
  options: DiffAdapterOptions,
) => `${entry.id}:${options.intraline ?? "word"}`;

export const prepareEntryPresentation = async (
  document: PreparedDiffDocument,
  entry: DiffEntry,
  options: DiffAdapterOptions,
  signal: AbortSignal,
): Promise<EntryPresentation> => {
  signal.throwIfAborted();
  const key = entryPresentationKey(entry, options);
  const cached = document.presentations.get(key);
  if (cached) return cached;
  const oldLanguage = getLanguageFromFileName(entry.oldPath ?? entry.newPath);
  const newLanguage = getLanguageFromFileName(entry.newPath ?? entry.oldPath);
  await Promise.all([
    ensurePrismLanguage(oldLanguage),
    ensurePrismLanguage(newLanguage),
  ]);
  signal.throwIfAborted();
  const result: EntryPresentation = {
    oldTokens: new Map(),
    newTokens: new Map(),
    edits: new Map(),
    skipped: false,
  };
  let yieldedAt = Date.now();
  for (const hunk of entry.hunks) {
    signal.throwIfAborted();
    for (const side of ["old", "new"] as const) {
      const lines = hunk.lines.filter((line) =>
        side === "old" ? line.kind !== "insert" : line.kind !== "delete",
      );
      const source = lines.map((line) => displayCodeText(line.text)).join("\n");
      const tokens =
        source.length <= DIFF_LIMITS.highlightUnits
          ? highlightCode(source, side === "old" ? oldLanguage : newLanguage)
          : undefined;
      lines.forEach((line, index) => {
        const segments = tokens?.[index];
        if (segments)
          (side === "old" ? result.oldTokens : result.newTokens).set(
            line.id,
            segments,
          );
      });
    }
    const edits = calculateIntraline(hunk.lines, options.intraline);
    edits.edits.forEach((ranges, id) => result.edits.set(id, ranges));
    result.skipped ||= edits.skipped;
    if (Date.now() - yieldedAt >= DIFF_LIMITS.taskBudgetMs) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      yieldedAt = Date.now();
    }
  }
  signal.throwIfAborted();
  // 只保留最近访问的少量条目，避免语言 tokens 随文件导航无限增长。
  if (document.presentations.size >= 8)
    document.presentations.delete(document.presentations.keys().next().value!);
  document.presentations.set(key, result);
  return result;
};

export const prepareDiff = async (
  content: ResolvedContent,
  context: PrepareContext,
  options: DiffAdapterOptions,
) => {
  const bytes = await content.getArrayBuffer();
  context.signal.throwIfAborted();
  let rawText: string;
  try {
    rawText = decodeTextBytes(bytes, detectTextEncoding(bytes));
  } catch (cause) {
    throw Object.assign(new Error("Patch decoding failed", { cause }), {
      downloadReason: "decode-failed",
    });
  }
  const document = await parseDiffDocument(rawText, context.signal);
  const first = document.entries[0];
  if (first)
    await prepareEntryPresentation(document, first, options, context.signal);
  context.signal.throwIfAborted();
  return document;
};
