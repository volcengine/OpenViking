/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  MDRendererMermaidStreamStatus,
  MDRendererMermaidThemeConfig,
} from "../../types";

export type MermaidSourceUpdateKind =
  | "initial"
  | "append"
  | "fence-close"
  | "replace"
  | "config-change";

export interface MermaidSourceIdentity {
  code: string;
  comparableCode: string;
  configKey: string;
  streamStatus: MDRendererMermaidStreamStatus;
}

const stableSerialize = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(",")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(
        ([key, entryValue]) =>
          `${JSON.stringify(key)}:${stableSerialize(entryValue)}`,
      )
      .join(",")}}`;
  }

  return JSON.stringify(value) ?? "undefined";
};

export const createMermaidConfigKey = (
  config: MDRendererMermaidThemeConfig,
): string => stableSerialize(config);

/**
 * Markdown parsers expose a synthetic trailing newline while a fenced block is
 * open. Removing one newline gives source identity checks a stable comparison
 * value without changing the code passed to Mermaid.
 */
export const normalizeMermaidComparableCode = (code: string): string =>
  code.endsWith("\n") ? code.slice(0, -1) : code;

const isCompletedFenceTail = (tail: string): boolean =>
  /[`~]/.test(tail) && /^[`~\s]+$/.test(tail);

export const classifyMermaidSourceUpdate = (
  previous: MermaidSourceIdentity | undefined,
  next: MermaidSourceIdentity,
): MermaidSourceUpdateKind => {
  if (!previous) {
    return "initial";
  }

  if (previous.configKey !== next.configKey) {
    return "config-change";
  }

  if (next.comparableCode.startsWith(previous.comparableCode)) {
    return "append";
  }

  const removedTail = previous.comparableCode.startsWith(next.comparableCode)
    ? previous.comparableCode.slice(next.comparableCode.length)
    : "";
  if (
    previous.streamStatus === "loading" &&
    next.streamStatus === "done" &&
    isCompletedFenceTail(removedTail)
  ) {
    return "fence-close";
  }

  return "replace";
};

export const isMermaidPrefixCompatible = (
  renderedCode: string,
  latestCode: string,
): boolean =>
  normalizeMermaidComparableCode(latestCode).startsWith(
    normalizeMermaidComparableCode(renderedCode),
  );
