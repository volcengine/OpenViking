/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useMemo, useRef } from "react";

import type { EnvCapabilities } from "../../shared";
import type {
  FileAdapter,
  FileViewerCoreProps,
  FileViewerFileType,
  ViewerState,
  ViewerViewMode,
} from "../types";
import { getEffectiveViewMode, getEffectiveViewModes } from "./helpers";

interface Options {
  /** 当前已就绪的 Adapter；未就绪时不解析视图模式。 */
  adapter?: FileAdapter;
  env: EnvCapabilities;
  fileType: FileViewerFileType;
  /** 视图模式变化时通知；受控与非受控模式都会调用。 */
  onViewModeChange?: FileViewerCoreProps["onViewModeChange"];
  /** 非受控模式下 Core 持有的视图状态。 */
  viewerState: ViewerState;
  /** 非受控模式下写入 Core 持有的视图状态。 */
  setViewerState: (viewMode: ViewerViewMode) => void;
  /** 受控视图模式；传入后组件不再自行保存视图模式。 */
  viewMode?: ViewerViewMode;
}

/**
 * 解析受控或非受控视图模式，并统一处理切换请求。
 *
 * 受控语义与 `useFullscreen` 一致：`changeViewMode` 是唯一写入入口，受控时
 * 不写内部状态、非受控时写入内部状态，两种模式都会通知 `onViewModeChange`。
 * 受控值不在可用模式内时回退到 Adapter 默认可用模式。
 */
export const useViewMode = ({
  adapter,
  env,
  fileType,
  onViewModeChange,
  viewerState,
  setViewerState,
  viewMode,
}: Options) => {
  const context = useMemo(
    () => ({ env, fileType, mode: adapter?.mode ?? "content-based" }),
    [adapter?.mode, env, fileType],
  );
  const isControlled = viewMode !== undefined;
  const reportedViewMode = viewerState.viewMode;
  const effectiveState = useMemo(
    () => (isControlled ? { ...viewerState, viewMode } : viewerState),
    [isControlled, viewMode, viewerState],
  );
  const currentViewMode = adapter
    ? getEffectiveViewMode(adapter, context, effectiveState)
    : undefined;
  const availableViewModes = useMemo(
    () => (adapter ? getEffectiveViewModes(adapter, viewerState) : undefined),
    [adapter, viewerState],
  );

  const changeViewMode = useCallback(
    (nextViewMode: ViewerViewMode) => {
      if (nextViewMode === currentViewMode) return;
      if (!availableViewModes?.some(({ value }) => value === nextViewMode)) {
        return;
      }
      if (!isControlled) setViewerState(nextViewMode);
      onViewModeChange?.(nextViewMode);
    },
    [
      availableViewModes,
      currentViewMode,
      isControlled,
      onViewModeChange,
      setViewerState,
    ],
  );

  // Adapter 可主动降级视图（如 Word 版式渲染失败退回阅读视图），并会通过
  // `onViewerStateChange` 上报。受控模式下把它当作一次切换请求交给调用方
  // 决定是否采纳；只响应渲染期的新上报，避免切换 source 时的旧值误报。
  const previousReportedRef = useRef(reportedViewMode);
  useEffect(() => {
    const previous = previousReportedRef.current;
    previousReportedRef.current = reportedViewMode;
    if (!isControlled || reportedViewMode === undefined) return;
    if (previous === reportedViewMode || reportedViewMode === viewMode) return;
    if (!availableViewModes?.some(({ value }) => value === reportedViewMode)) {
      return;
    }
    onViewModeChange?.(reportedViewMode);
  }, [
    availableViewModes,
    isControlled,
    onViewModeChange,
    reportedViewMode,
    viewMode,
  ]);

  return { availableViewModes, changeViewMode, currentViewMode };
};
