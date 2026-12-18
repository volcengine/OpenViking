/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { DIFF_LIMITS, DiffLimitError } from "./limits.config";
import type { DiffPart, SourceLine } from "./model";

export const HUNK_HEADER =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)\r?$/;
const MAIL_START = /^From [\da-f]{40,64} Mon Sep 17 00:00:00 2001\r?$/i;
const GIT_START = /^diff --(?:git|cc|combined) /;

export const scanSourceLines = (rawText: string): SourceLine[] => {
  const lines: SourceLine[] = [];
  let start = 0;
  while (start < rawText.length) {
    if (lines.length >= DIFF_LIMITS.physicalLines) throw new DiffLimitError();
    const newline = rawText.indexOf("\n", start);
    const end = newline < 0 ? rawText.length : newline;
    if (end - start > DIFF_LIMITS.displayLineUnits) throw new DiffLimitError();
    const fullEnd = newline < 0 ? end : end + 1;
    lines.push({
      start,
      end,
      fullEnd,
      text: rawText.slice(start, end),
      number: lines.length + 1,
    });
    start = fullEnd;
  }
  return lines;
};

const decodeHeader = (value: string) =>
  value.replace(
    /=\?([^?]+)\?([bq])\?([^?]*)\?=/gi,
    (original: string, charset: string, transfer: string, encoded: string) => {
      try {
        const decoded =
          transfer.toLowerCase() === "b"
            ? atob(encoded)
            : encoded
                .replaceAll("_", " ")
                .replace(/=([\da-f]{2})/gi, (_: string, hex: string) =>
                  String.fromCharCode(Number.parseInt(hex, 16)),
                );
        return new TextDecoder(charset).decode(
          Uint8Array.from(decoded, (char) => char.charCodeAt(0)),
        );
      } catch {
        return original;
      }
    },
  );

export interface EnvelopeEntry {
  startLine: number;
  endLine: number;
}
export interface EnvelopePart {
  part: DiffPart;
  entries: readonly EnvelopeEntry[];
  unsupportedMail: boolean;
}

/** 只定位外层封装和原文范围，Unified hunk 的语义解析交给 jsdiff。 */
export const scanEnvelope = (
  lines: readonly SourceLine[],
  rawLength: number,
): EnvelopePart[] => {
  const partStarts = [0];
  for (let index = 1; index < lines.length; index++) {
    if (MAIL_START.test(lines[index].text)) {
      partStarts.push(index);
      if (partStarts.length > DIFF_LIMITS.files) throw new DiffLimitError();
    }
  }
  let bodyLines = 0;
  let fileCount = 0;
  let hunkCount = 0;
  return partStarts.map((start, partIndex) => {
    const end = partStarts[partIndex + 1] ?? lines.length;
    const mail = MAIL_START.test(lines[start]?.text ?? "");
    let headerEnd = start;
    if (mail) {
      while (headerEnd < end && lines[headerEnd].text.replace(/\r$/, "") !== "")
        headerEnd++;
    }
    const headers = mail
      ? lines
          .slice(start, headerEnd)
          .map((line) => line.text)
          .join("\n")
          .replace(/\n[ \t]+/g, " ")
      : "";
    const subject = /^Subject:\s*(.*)$/im.exec(headers)?.[1]?.trim();
    const part: DiffPart = {
      index: partIndex,
      title: subject ? decodeHeader(subject) : undefined,
      sourceSpan: {
        start: lines[start]?.start ?? 0,
        end: lines[end]?.start ?? rawLength,
      },
    };
    const unsupportedMail =
      /Content-Type:\s*multipart\//i.test(headers) ||
      /Content-Transfer-Encoding:\s*(?:base64|quoted-printable)/i.test(headers);
    if (unsupportedMail)
      return {
        part,
        entries: [{ startLine: start, endLine: end }],
        unsupportedMail,
      };
    const starts: number[] = [];
    let oldRemaining = 0;
    let newRemaining = 0;
    let hasHunk = false;
    let git = false;
    let parseEnd = end;
    for (let index = mail ? headerEnd : start; index < end; index++) {
      const value = lines[index].text;
      const strong = GIT_START.test(value);
      const inHunk = oldRemaining > 0 || newRemaining > 0;
      const unified =
        !inHunk &&
        /^--- /.test(value) &&
        /^\+\+\+ /.test(lines[index + 1]?.text ?? "");
      if (strong || (unified && (!git || hasHunk))) {
        starts.push(index);
        if (++fileCount > DIFF_LIMITS.files) throw new DiffLimitError();
        oldRemaining = newRemaining = 0;
        hasHunk = false;
        git = strong;
      }
      const header = HUNK_HEADER.exec(value);
      if (header) {
        if (++hunkCount > DIFF_LIMITS.hunks) throw new DiffLimitError();
        if (!starts.length) {
          starts.push(index);
          if (++fileCount > DIFF_LIMITS.files) throw new DiffLimitError();
        }
        hasHunk = true;
        oldRemaining = Number(header[2] ?? 1);
        newRemaining = Number(header[4] ?? 1);
      } else if (inHunk && !strong) {
        const operation = value[0] ?? " ";
        if (operation === " " || operation === "-" || operation === "+") {
          if (++bodyLines > DIFF_LIMITS.bodyLines) throw new DiffLimitError();
          if (operation !== "+") oldRemaining--;
          if (operation !== "-") newRemaining--;
        }
      } else if (mail && starts.length && value.replace(/\r$/, "") === "-- ") {
        parseEnd = index;
        break;
      }
    }
    const entries = starts.length
      ? starts.map((line, index) => ({
          startLine: line,
          endLine: starts[index + 1] ?? parseEnd,
        }))
      : [{ startLine: start, endLine: parseEnd }];
    return { part, entries, unsupportedMail: false };
  });
};
