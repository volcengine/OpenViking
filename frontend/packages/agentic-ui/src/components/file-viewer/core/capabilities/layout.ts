/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** 计算内容完整适配容器时所需的尺寸输入。 */
export interface FitContainerInput {
  /** 容器可用高度，单位为 CSS 像素。 */
  containerHeight: number;
  /** 容器可用宽度，单位为 CSS 像素。 */
  containerWidth: number;
  /** 内容原始高度，单位为 CSS 像素。 */
  contentHeight: number;
  /** 内容原始宽度，单位为 CSS 像素。 */
  contentWidth: number;
  /** 返回值允许的最小缩放倍率，默认 0.25。 */
  minScale?: number;
}

export const fitContainerScale = ({
  containerHeight,
  containerWidth,
  contentHeight,
  contentWidth,
  minScale = 0.25,
}: FitContainerInput) => {
  if (
    containerHeight <= 0 ||
    containerWidth <= 0 ||
    contentHeight <= 0 ||
    contentWidth <= 0
  ) {
    return 1;
  }
  return Math.max(
    minScale,
    Math.min(containerWidth / contentWidth, containerHeight / contentHeight),
  );
};
