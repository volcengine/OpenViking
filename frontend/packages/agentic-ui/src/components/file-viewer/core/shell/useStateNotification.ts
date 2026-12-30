/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useRef } from "react";

import type { FileViewerCoreProps, FileViewerState } from "../types";

export const useStateNotification = (
  state: FileViewerState,
  onStateChange: FileViewerCoreProps["onStateChange"],
) => {
  const lastStateRef = useRef<FileViewerState | null>(null);

  useEffect(() => {
    if (lastStateRef.current === state) return;
    lastStateRef.current = state;
    onStateChange?.(state);
  }, [onStateChange, state]);
};
