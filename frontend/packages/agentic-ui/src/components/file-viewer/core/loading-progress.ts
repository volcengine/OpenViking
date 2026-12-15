/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { PreviewProgress } from "./types";

export const INITIAL_RENDER_PROGRESS = 0.75;

/** 百分比为整个预览流程的估算；首帧完成前给渲染保留进度空间。 */
export const advancePreviewProgress = (
  previous: PreviewProgress | undefined,
  next: PreviewProgress,
  stage: "prepare" | "render",
): PreviewProgress => {
  const start = stage === "prepare" ? 0 : INITIAL_RENDER_PROGRESS;
  const end = stage === "prepare" ? INITIAL_RENDER_PROGRESS : 0.99;
  const local = next.value;
  const mapped =
    local !== undefined && Number.isFinite(local)
      ? start + Math.max(0, Math.min(1, local)) * (end - start)
      : (previous?.value ?? (stage === "render" ? start : undefined));
  return {
    phase: next.phase.slice(0, 100),
    label: next.label.slice(0, 300),
    value:
      mapped === undefined
        ? undefined
        : Math.round(Math.max(previous?.value ?? start, mapped) * 1_000_000) /
          1_000_000,
    estimated: true,
  };
};
