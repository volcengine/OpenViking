/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export const DEFAULT_ANNOTATION_THEME = {
  borderOpacity: 0.72,
  color: "currentColor",
  fillOpacity: 0.22,
} as const;

export const ANNOTATION_COLOR_CSS_VALUE =
  "var(--agentic-file-viewer-annotation-color, rgb(var(--primary-6)))";
export const ANNOTATION_FILL_OPACITY_CSS_VALUE =
  "var(--agentic-file-viewer-annotation-fill-opacity, 0.22)";
export const ANNOTATION_BORDER_OPACITY_CSS_VALUE =
  "var(--agentic-file-viewer-annotation-border-opacity, 0.72)";

export interface AnnotationTheme {
  borderOpacity: number;
  color: string;
  fillOpacity: number;
}

export const getSafeAnnotationColor = (
  value: string | undefined,
  fallback: string = DEFAULT_ANNOTATION_THEME.color,
) => {
  if (!value || /[;{}]/.test(value)) return fallback;
  if (typeof CSS !== "undefined" && CSS.supports?.("color", value)) {
    return value;
  }
  return /^(?:#[\da-f]{3,8}|(?:rgb|hsl)a?\([^)]*\)|[a-z]+)$/i.test(value)
    ? value
    : fallback;
};

const parseOpacity = (value: string, fallback: number) => {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : fallback;
};

export const resolveAnnotationTheme = (
  element?: Element | null,
): AnnotationTheme => {
  if (!element || typeof getComputedStyle === "undefined") {
    return { ...DEFAULT_ANNOTATION_THEME };
  }
  const style = getComputedStyle(element);
  return {
    borderOpacity: parseOpacity(
      style.getPropertyValue("--agentic-file-viewer-annotation-border-opacity"),
      DEFAULT_ANNOTATION_THEME.borderOpacity,
    ),
    color: getSafeAnnotationColor(
      style.getPropertyValue("--agentic-file-viewer-annotation-color").trim(),
      DEFAULT_ANNOTATION_THEME.color,
    ),
    fillOpacity: parseOpacity(
      style.getPropertyValue("--agentic-file-viewer-annotation-fill-opacity"),
      DEFAULT_ANNOTATION_THEME.fillOpacity,
    ),
  };
};

const expandHex = (color: string) => {
  const match = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color);
  if (!match) return null;
  const value =
    match[1].length === 3
      ? [...match[1]].map((part) => `${part}${part}`).join("")
      : match[1];
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ] as const;
};

export const withAnnotationOpacity = (color: string, opacity: number) => {
  const rgb = expandHex(color);
  if (rgb) return `rgba(${rgb.join(", ")}, ${opacity})`;
  return `color-mix(in srgb, ${color} ${opacity * 100}%, transparent)`;
};

export const getAnnotationFillColor = (
  value: string | undefined,
  theme: AnnotationTheme,
) =>
  withAnnotationOpacity(
    getSafeAnnotationColor(value, theme.color),
    theme.fillOpacity,
  );

export const getAnnotationBorderColor = (
  value: string | undefined,
  theme: AnnotationTheme,
) =>
  withAnnotationOpacity(
    getSafeAnnotationColor(value, theme.color),
    theme.borderOpacity,
  );
