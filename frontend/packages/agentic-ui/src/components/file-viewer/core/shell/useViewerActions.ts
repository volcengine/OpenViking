/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useState,
} from "react";

import type { FileViewerCoreProps, ViewerState } from "../types";
import { toFileViewerError } from "./helpers";
import type { WorkState } from "./state";

interface Options {
  onError: FileViewerCoreProps["onError"];
  workState: WorkState;
  setViewerState: Dispatch<SetStateAction<ViewerState>>;
  setWorkState: Dispatch<SetStateAction<WorkState>>;
}

export const useViewerActions = ({
  onError,
  workState,
  setViewerState,
  setWorkState,
}: Options) => {
  const [retryVersion, setRetryVersion] = useState(0);

  const handleViewerStateChange = useCallback(
    (state: Partial<ViewerState>) => {
      setViewerState((current) => ({ ...current, ...state }));
    },
    [setViewerState],
  );
  const handleRendererError = useCallback(
    (cause: unknown) => {
      const error = toFileViewerError("render", cause);
      setWorkState({ error, state: "error" });
      onError?.(error);
    },
    [onError, setWorkState],
  );
  const retry = useCallback(() => setRetryVersion((value) => value + 1), []);
  const confirm = useCallback(() => {
    if (workState.state === "confirm") workState.continuePreview(true);
  }, [workState]);
  const cancel = useCallback(() => {
    if (workState.state === "confirm") workState.continuePreview(false);
  }, [workState]);

  return {
    cancel,
    confirm,
    handleRendererError,
    handleViewerStateChange,
    retry,
    retryVersion,
  };
};
