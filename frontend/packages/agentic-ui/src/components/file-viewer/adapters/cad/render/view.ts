/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CadBounds, CadPoint } from "../types";

export const MAX_CANVAS_PIXELS = 8_000_000;
export const MAX_RENDER_TARGET_PIXELS = 4_000_000;
export const MAX_DEVICE_PIXEL_RATIO = 2;
export const MAX_CANVAS_DIMENSION = 8192;
export const MAX_THUMBNAIL_PIXELS = 1_000_000;
export const MAX_ATLAS_COUNT = 8;
export const ATLAS_SIZE = 1024;

export function boundedPixelRatio(
  width: number,
  height: number,
  ratio: number,
) {
  const area = Math.max(1, width) * Math.max(1, height);
  return Math.min(
    Number.isFinite(ratio) && ratio > 0 ? ratio : 1,
    MAX_DEVICE_PIXEL_RATIO,
    MAX_CANVAS_DIMENSION / Math.max(1, width),
    MAX_CANVAS_DIMENSION / Math.max(1, height),
    Math.sqrt(MAX_CANVAS_PIXELS / area),
  );
}

export function fitCadBounds(bounds: CadBounds, aspect: number) {
  const extent = bounds.max.map((v, i) => Math.max(0, v - bounds.min[i]));
  const center = bounds.min.map((v, i) => v + extent[i] / 2);
  const radius = Math.max(1e-6, Math.hypot(...extent) / 2);
  const height =
    Math.max(extent[1], extent[0] / Math.max(0.01, aspect), 1e-6) * 1.1;
  return { center, height, radius };
}

export function cadDepthRange(
  bounds: CadBounds,
  cameraPosition: CadPoint,
  forward: CadPoint,
) {
  let centerDepth = 0;
  let halfDepth = 0;
  for (let axis = 0; axis < 3; axis++) {
    const half = (bounds.max[axis] - bounds.min[axis]) / 2;
    centerDepth +=
      (bounds.min[axis] + half - cameraPosition[axis]) * forward[axis];
    halfDepth += half * Math.abs(forward[axis]);
  }
  // 保留浮点变换余量，同时避免按全图半径大幅扩展正交深度范围。
  const padding = Math.max(
    1e-6,
    (Math.abs(centerDepth) + halfDepth) * 1e-6,
    halfDepth * 0.01,
  );
  const near = Math.max(1e-6, centerDepth - halfDepth - padding);
  return {
    near,
    far: Math.max(near + padding, centerDepth + halfDepth + padding),
  };
}

export function srgbToLinear(value: number) {
  const bounded = Math.min(1, Math.max(0, value));
  return bounded <= 0.04045
    ? bounded / 12.92
    : ((bounded + 0.055) / 1.055) ** 2.4;
}

export function safeThumbnailSize(
  width: number,
  height: number,
  bytes: number,
) {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_CANVAS_DIMENSION &&
    height <= MAX_CANVAS_DIMENSION &&
    width * height <= MAX_THUMBNAIL_PIXELS &&
    bytes === width * height * 4
  );
}
