/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export type MarkdownFenceMarker = "`" | "~";

export interface OpenMarkdownFence {
  marker: MarkdownFenceMarker;
  length: number;
  info: string;
  language: string;
}

export type MarkdownFenceSegment =
  | {
      type: "text";
      value: string;
    }
  | {
      type: "fence";
      value: string;
      fence: OpenMarkdownFence;
      closed: boolean;
    };

const OPEN_FENCE_REGEX = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/;

const parseOpeningFence = (line: string): OpenMarkdownFence | null => {
  const match = line.match(OPEN_FENCE_REGEX);
  if (!match) {
    return null;
  }

  const fence = match[1];
  const marker = fence[0] as MarkdownFenceMarker;
  const info = match[2].trim();

  // CommonMark does not allow backticks in the info string of a backtick fence.
  if (marker === "`" && info.includes("`")) {
    return null;
  }

  return {
    marker,
    length: fence.length,
    info,
    language: info.match(/^\S*/)?.[0] ?? "",
  };
};

const isClosingFence = (line: string, open: OpenMarkdownFence) => {
  const trimmed = line.replace(/\r$/, "");
  const match = trimmed.match(/^ {0,3}(`+|~+)[ \t]*$/);
  return Boolean(
    match && match[1][0] === open.marker && match[1].length >= open.length,
  );
};

/**
 * Returns the fenced code block that is still open at the end of `source`.
 * Only one fence can be open at a time, so a single document-order scan is
 * enough for backtick, tilde, and variable-length CommonMark fences.
 */
export const findTrailingOpenFence = (
  source: string,
): OpenMarkdownFence | null => {
  let open: OpenMarkdownFence | null = null;

  for (const line of source.split("\n")) {
    if (open) {
      if (isClosingFence(line, open)) {
        open = null;
      }
      continue;
    }

    open = parseOpeningFence(line);
  }

  return open;
};

/**
 * Splits Markdown without changing line endings so source repair can operate
 * on prose while treating fenced code as opaque.
 */
export const splitMarkdownFenceSegments = (
  source: string,
): MarkdownFenceSegment[] => {
  const segments: MarkdownFenceSegment[] = [];
  let text = "";
  let fenced = "";
  let open: OpenMarkdownFence | null = null;

  const flushText = () => {
    if (text) {
      segments.push({ type: "text", value: text });
      text = "";
    }
  };

  for (const lineWithEnding of source.match(/[^\n]*(?:\n|$)/g) ?? []) {
    if (!lineWithEnding) {
      continue;
    }

    const line = lineWithEnding.endsWith("\n")
      ? lineWithEnding.slice(0, -1)
      : lineWithEnding;

    if (open) {
      fenced += lineWithEnding;
      if (isClosingFence(line, open)) {
        segments.push({
          type: "fence",
          value: fenced,
          fence: open,
          closed: true,
        });
        fenced = "";
        open = null;
      }
      continue;
    }

    const opening = parseOpeningFence(line);
    if (opening) {
      flushText();
      open = opening;
      fenced = lineWithEnding;
    } else {
      text += lineWithEnding;
    }
  }

  if (open) {
    segments.push({
      type: "fence",
      value: fenced,
      fence: open,
      closed: false,
    });
  } else {
    flushText();
  }

  return segments;
};

export const closeTrailingFence = (source: string) => {
  const open = findTrailingOpenFence(source);
  if (!open) {
    return source;
  }

  const separator = source.endsWith("\n") ? "" : "\n";
  return `${source}${separator}${open.marker.repeat(open.length)}`;
};
