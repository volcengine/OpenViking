/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import classNames from "clsx";
import { type FC, useMemo } from "react";

import type {
  FileViewerAnnotation,
  ImageAnchor,
  ImageRegion,
} from "../../core/types";
import {
  ANNOTATION_BORDER_OPACITY_CSS_VALUE,
  ANNOTATION_COLOR_CSS_VALUE,
  ANNOTATION_FILL_OPACITY_CSS_VALUE,
  getSafeAnnotationColor,
} from "../../shared";

interface Props {
  annotations: readonly FileViewerAnnotation[];
  className?: string;
  naturalHeight: number;
  naturalWidth: number;
}

const clampUnit = (value: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

export const normalizeImageRegion = (region: ImageRegion): ImageRegion => {
  if (region.kind === "polygon") {
    return {
      kind: "polygon",
      points: region.points.map(([x, y]) => [clampUnit(x), clampUnit(y)]),
    };
  }
  const x = clampUnit(region.x);
  const y = clampUnit(region.y);
  return {
    height: Math.min(clampUnit(region.height), 1 - y),
    kind: "rect",
    width: Math.min(clampUnit(region.width), 1 - x),
    x,
    y,
  };
};

export const ImageAnnotationOverlay: FC<Props> = ({
  annotations,
  className,
  naturalHeight,
  naturalWidth,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const regions = useMemo(
    () =>
      annotations.flatMap((annotation) => {
        const anchor = annotation.anchor as Partial<ImageAnchor>;
        return Array.isArray(anchor.regions)
          ? anchor.regions.map((region) => ({
              annotation,
              region: normalizeImageRegion(region as ImageRegion),
            }))
          : [];
      }),
    [annotations],
  );

  if (naturalWidth <= 0 || naturalHeight <= 0 || regions.length === 0) {
    return null;
  }

  return (
    <svg
      aria-hidden="true"
      className={classNames(`${prefixCls}-image__annotations`, className)}
      data-annotation-overlay
      preserveAspectRatio="xMidYMid meet"
      viewBox={`0 0 ${naturalWidth} ${naturalHeight}`}
    >
      {regions.map(({ annotation, region }, index) => {
        const color = getSafeAnnotationColor(
          annotation.color,
          ANNOTATION_COLOR_CSS_VALUE,
        );
        if (region.kind === "rect") {
          return (
            <rect
              fill={color}
              fillOpacity={ANNOTATION_FILL_OPACITY_CSS_VALUE}
              height={region.height * naturalHeight}
              key={`${annotation.id}-${index}`}
              stroke={color}
              strokeOpacity={ANNOTATION_BORDER_OPACITY_CSS_VALUE}
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
              width={region.width * naturalWidth}
              x={region.x * naturalWidth}
              y={region.y * naturalHeight}
            />
          );
        }
        return (
          <polygon
            fill={color}
            fillOpacity={ANNOTATION_FILL_OPACITY_CSS_VALUE}
            key={`${annotation.id}-${index}`}
            points={region.points
              .map(([x, y]) => `${x * naturalWidth},${y * naturalHeight}`)
              .join(" ")}
            stroke={color}
            strokeOpacity={ANNOTATION_BORDER_OPACITY_CSS_VALUE}
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
          />
        );
      })}
    </svg>
  );
};
