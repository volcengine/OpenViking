/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import type { MDRendererCodeBlockHighlighterProps } from "../../types";

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const normalizeLanguageClass = (language?: string) =>
  language ? `language-${language.toLowerCase()}` : undefined;

export const LightCodeBlockHighlighter = ({
  code,
  language,
  dark,
  showLineNumbers,
}: MDRendererCodeBlockHighlighterProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const lineCount = showLineNumbers ? Math.max(1, code.split("\n").length) : 0;

  return (
    <pre
      className={clsx(
        `${prefixCls}__code-shell`,
        (dark ?? agenticConfig.resolvedTheme === "dark")
          ? `${prefixCls}__code-shell--dark`
          : `${prefixCls}__code-shell--light`,
        showLineNumbers && `${prefixCls}__code-shell--with-line-numbers`,
      )}
    >
      {showLineNumbers && (
        <span className={`${prefixCls}__code-line-numbers`} aria-hidden="true">
          {Array.from({ length: lineCount }, (_, i) => (
            <span key={i}>{i + 1}</span>
          ))}
        </span>
      )}
      <code
        className={clsx(
          `${prefixCls}__code-content`,
          normalizeLanguageClass(language),
        )}
        data-copy-text={code}
        dangerouslySetInnerHTML={{ __html: escapeHtml(code) }}
      />
    </pre>
  );
};

export default LightCodeBlockHighlighter;
