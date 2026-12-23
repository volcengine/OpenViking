/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useMemo } from "react";

import type { EnvCapabilities } from "../../shared";
import {
  intersectCapabilities,
  resolveHostCapabilities,
  type ResolvedCapabilities,
} from "../capabilities";
import type {
  FileViewerCoreProps,
  ViewerHandle,
  ViewerState,
  ViewerViewMode,
  ViewerViewModeOption,
} from "../types";
import { getAdapterFileType, mergeRuntimeCapabilities } from "./helpers";
import type { WorkState } from "./state";

interface Options {
  /** 由 Core 解析后的可用视图模式。 */
  availableViewModes?: readonly ViewerViewModeOption[];
  capabilities: FileViewerCoreProps["capabilities"];
  /** 由 Core 解析后的当前视图模式，供 Adapter 收紧能力。 */
  currentViewMode?: ViewerViewMode;
  env: EnvCapabilities;
  source: FileViewerCoreProps["source"];
  viewerHandle: ViewerHandle | null;
  workState: WorkState;
}

export const useViewerCapabilities = ({
  availableViewModes,
  capabilities,
  currentViewMode,
  env,
  source,
  viewerHandle,
  workState,
}: Options) => {
  const host = useMemo(
    () => resolveHostCapabilities(capabilities),
    [capabilities],
  );
  const adapter = useMemo<ResolvedCapabilities>(() => {
    if (workState.state !== "ready") return host;
    const policy =
      workState.adapter.resolveToolbarCapabilities?.({
        env,
        fileType: getAdapterFileType(workState.adapter, source),
        mode: workState.mode,
        viewMode: currentViewMode,
      }) ?? {};
    return intersectCapabilities(host, policy);
  }, [currentViewMode, env, host, source, workState]);

  const runtime = useMemo(() => {
    if (workState.state !== "ready") {
      return {
        ...adapter,
        page: false,
        search: false,
        selectionTool: false,
        viewMode: false,
        zoom: false,
      };
    }
    return mergeRuntimeCapabilities(adapter, viewerHandle, availableViewModes);
  }, [adapter, availableViewModes, viewerHandle, workState]);

  return { adapterCapabilities: adapter, runtimeCapabilities: runtime };
};
