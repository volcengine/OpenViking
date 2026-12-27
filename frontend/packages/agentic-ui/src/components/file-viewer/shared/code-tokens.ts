/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import Prism from "prismjs";

export interface TokenSegment {
  text: string;
  types: string[];
}

const appendToken = (
  value: string | Prism.Token,
  types: readonly string[],
  target: TokenSegment[],
) => {
  if (typeof value === "string") {
    target.push({ text: value, types: [...types] });
    return;
  }
  const aliases = Array.isArray(value.alias)
    ? value.alias
    : value.alias
      ? [value.alias]
      : [];
  const nextTypes = [...types, value.type, ...aliases];
  if (Array.isArray(value.content)) {
    value.content.forEach((child) => appendToken(child, nextTypes, target));
  } else {
    appendToken(value.content, nextTypes, target);
  }
};

export const splitPrismTokensIntoLines = (
  tokens: Array<string | Prism.Token>,
) => {
  const flat: TokenSegment[] = [];
  tokens.forEach((token) => appendToken(token, [], flat));
  const lines: TokenSegment[][] = [[]];
  flat.forEach((segment) => {
    const parts = segment.text.split("\n");
    parts.forEach((part, index) => {
      if (part) lines.at(-1)?.push({ ...segment, text: part });
      if (index < parts.length - 1) lines.push([]);
    });
  });
  return lines;
};

export const highlightCode = (text: string, language?: string) => {
  const grammar = language ? Prism.languages[language] : undefined;
  if (!text || !grammar) return undefined;
  try {
    return splitPrismTokensIntoLines(Prism.tokenize(text, grammar));
  } catch {
    return undefined;
  }
};
