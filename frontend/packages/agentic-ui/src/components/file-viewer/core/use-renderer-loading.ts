/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect } from "react";
import type { PreviewProgress, RendererBaseProps } from "./types";

/** Keep renderer-specific readiness out of the format-independent shell. */
export const useRendererLoading = (
  report: RendererBaseProps["onLoadingChange"],
  loading: boolean,
  progress?: PreviewProgress,
) => {
  const {
    phase = "render",
    label = "",
    value,
    estimated = true,
  } = progress ?? {};
  useEffect(() => {
    report?.(loading ? { phase, label, value, estimated } : null);
  }, [report, loading, phase, label, value, estimated]);
};
