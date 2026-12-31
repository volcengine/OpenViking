/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useRef } from "react";

import type {
  FileViewerCoreProps,
  FileViewerSelection,
  ViewerViewMode,
} from "../types";

export const useSelectionLifecycle = (
  source: FileViewerCoreProps["source"],
  viewMode: ViewerViewMode | undefined,
  onSelectionChange: FileViewerCoreProps["onSelectionChange"],
) => {
  const callbackRef = useRef(onSelectionChange);
  const sourceRef = useRef(source);
  const viewModeRef = useRef(viewMode);
  callbackRef.current = onSelectionChange;

  const emitSelection = useCallback((selection: FileViewerSelection | null) => {
    callbackRef.current?.(selection);
  }, []);

  useEffect(() => {
    if (sourceRef.current !== source) {
      sourceRef.current = source;
      emitSelection(null);
    }
  }, [emitSelection, source]);

  useEffect(() => {
    const previous = viewModeRef.current;
    viewModeRef.current = viewMode;
    if (previous !== undefined && previous !== viewMode) {
      emitSelection(null);
    }
  }, [emitSelection, viewMode]);

  useEffect(() => {
    return () => emitSelection(null);
  }, [emitSelection]);

  return onSelectionChange ? emitSelection : undefined;
};
