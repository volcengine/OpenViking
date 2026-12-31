/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import { useMemo } from "react";

import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";

import type { MDRendererTexProps } from "../../types";

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);

const texInput = new TeX({
  packages: ["base", "ams", "newcommand", "configmacros", "noundefined"],
});

const svgOutput = new SVG({ fontCache: "none" });

const mathDocument = mathjax.document("", {
  InputJax: texInput,
  OutputJax: svgOutput,
});

const normalizeTexSource = (tex: string) =>
  tex
    // Recover the common "\f" -> form-feed corruption seen in copied TeX like "\frac".
    .replace(/\f/g, "\\f")
    .replace(/[^\P{C}\n\t]+/gu, "");

export const renderMathSvg = (tex: string, display = false) => {
  const normalized = normalizeTexSource(tex);

  if (/\\?(?:href|url)\s*\{\s*javascript:/i.test(normalized)) {
    return null;
  }

  try {
    const result = mathDocument.convert(normalized, { display });
    const markup = adaptor.outerHTML(result);

    return markup.includes("data-mjx-error") ? null : markup;
  } catch {
    return null;
  }
};

export const MathJaxTex = ({
  tex,
  mode = "inline",
  className,
}: MDRendererTexProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const markup = useMemo(
    () => renderMathSvg(tex, mode === "display"),
    [mode, tex],
  );

  if (!markup) {
    return (
      <code
        className={clsx(`${prefixCls}__math-fallback`, className)}
        data-copy-text={tex}
      >
        {tex}
      </code>
    );
  }

  return (
    <span
      className={clsx(
        mode === "display"
          ? `${prefixCls}__math--display`
          : `${prefixCls}__math--inline`,
        className,
      )}
      data-copy-text={tex}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
};

export default MathJaxTex;
