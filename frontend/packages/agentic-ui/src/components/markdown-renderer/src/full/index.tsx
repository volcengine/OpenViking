/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { forwardRef } from "react";

import type { MDRendererController, MDRendererProps } from "../types";
import { MDRenderer as MDRendererLight } from "../ui/md-box";
import { ImageLightbox } from "../slots/image-lightbox";
import { MathJaxTex } from "../slots/mathjax-tex";
import { MermaidDiagram } from "../slots/mermaid-diagram";
import { PrismCodeBlockHighlighter } from "../slots/prism-code-block-highlighter";

export type {
  MDRendererController,
  MDRendererProps,
} from "../types";
export * from "../types";
export * from "../plugins";
export { createTextSlotsFromMatches } from "../text-slots";
export { useSmoothText } from "../engine/smooth";
export type {
  SmoothOnTextBreakParams,
  SmoothOnUpdateParams,
  SmoothOptions,
  UseSmoothTextReturnValue,
} from "../engine/smooth";

export const MDRenderer = forwardRef<MDRendererController, MDRendererProps>(
  function MDRendererFullRender({ slots, ...rest }, ref) {
    const mergedSlots = {
      Tex: MathJaxTex,
      Mermaid: MermaidDiagram,
      CodeBlockHighlighter: PrismCodeBlockHighlighter,
      Image: ImageLightbox,
      ...(slots ?? {}),
    };

    return <MDRendererLight ref={ref} slots={mergedSlots} {...rest} />;
  },
);

export { MDRendererLight };
