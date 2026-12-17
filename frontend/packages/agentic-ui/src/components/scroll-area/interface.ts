/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { CSSProperties, HTMLAttributes, ReactNode } from "react";

export type ScrollDirection = "horizontal" | "vertical";
export type ScrollEdge = "start" | "end";

export type ScrollToOptions = {
  smooth?: boolean;
};

export interface ScrollAreaHandle {
  scrollTo: (offset: number, options?: ScrollToOptions) => void;
  scrollToStart: (options?: ScrollToOptions) => void;
  scrollToEnd: (options?: ScrollToOptions) => void;
  scrollBy: (delta: number) => void;
  getViewport: () => HTMLDivElement | null;
}

export type ControlButtonProps = {
  className?: string;
  direction: ScrollDirection;
  edge: ScrollEdge;
  onClick: () => void;
};

export interface ScrollAreaProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  direction?: ScrollDirection;
  viewportClassName?: string;
  viewportStyle?: CSSProperties;
  contentClassName?: string;
  contentStyle?: CSSProperties;
  controlClassName?: string;
  maskClassName?: string;
  scrollStep?: number;
  maskSize?: number;
  /** 是否展示原生滚动条，默认 false（不展示）。 */
  showScrollbar?: boolean;
  smooth?: boolean;
  showControls?: "hover" | "always";
  renderControlButton?: (
    props: Pick<
      ControlButtonProps,
      "className" | "direction" | "edge" | "onClick"
    >,
  ) => ReactNode;
}
