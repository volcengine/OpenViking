/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { forwardRef } from "react";

import type { MDRendererController, MDRendererProps } from "../types";
import { MDRenderer as MDRendererLight } from "../ui/md-box";
import { LightCodeBlockHighlighter } from "../slots/light-code-block-highlighter";
import { LightTex } from "../slots/light-tex";
import { ImageLight } from "../slots/image-light";
import { LightMermaid } from "../slots/light-mermaid";
import {
  type UseLazyComponentOptions,
  useLazyComponent,
} from "./hooks/use-lazy-component";

export type MDRendererLazyProps = MDRendererProps &
  Pick<UseLazyComponentOptions, "retryInterval" | "retryTimes">;

export type MDRendererLazyController = MDRendererController;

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

// 懒加载组件的身份依赖 loader 引用；重新创建会使已加载的插槽退回 fallback。
const loadMathJaxTex = () => import("../slots/mathjax-tex");
const loadPrismHighlighter = () =>
  import("../slots/prism-code-block-highlighter");
const loadMermaid = () => import("../slots/mermaid-diagram");
const loadImageLightbox = () => import("../slots/image-lightbox");

export const MDRendererLazy = forwardRef<
  MDRendererLazyController,
  MDRendererLazyProps
>(function MDRendererLazyRender(
  { slots, retryTimes = 5, retryInterval = 100, ...rest },
  ref,
) {
  const LazyMathJaxTex = useLazyComponent(loadMathJaxTex, LightTex, {
    retryTimes,
    retryInterval,
  });

  const LazyPrismHighlighter = useLazyComponent(
    loadPrismHighlighter,
    LightCodeBlockHighlighter,
    { retryTimes, retryInterval },
  );

  const LazyMermaid = useLazyComponent(loadMermaid, LightMermaid, {
    retryTimes,
    retryInterval,
  });

  const LazyImageLightbox = useLazyComponent(loadImageLightbox, ImageLight, {
    retryTimes,
    retryInterval,
  });

  const mergedSlots = {
    Tex: LazyMathJaxTex,
    Mermaid: LazyMermaid,
    CodeBlockHighlighter: LazyPrismHighlighter,
    Image: LazyImageLightbox,
    ...(slots ?? {}),
  };

  return <MDRendererLight ref={ref} slots={mergedSlots} {...rest} />;
});

export { MDRendererLight };
