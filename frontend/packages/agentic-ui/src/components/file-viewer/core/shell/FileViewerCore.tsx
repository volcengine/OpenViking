/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { clsx } from "clsx";
import { type FC, useCallback, useMemo, useState } from "react";

import { createT, useEnvCapabilities, useResolvedLocale } from "../../shared";
import type {
  FileViewerCoreProps,
  ViewerHandle,
  ViewerState,
  ViewerViewMode,
} from "../types";
import { FileViewerRenderer } from "./FileViewerRenderer";
import { FileViewerStateContent } from "./FileViewerStateContent";
import { FileViewerToolbar } from "./FileViewerToolbar";
import { getAdapterFileType, getFileName } from "./helpers";
import type { WorkState } from "./state";
import { useAdapterRegistry } from "./useAdapterRegistry";
import { useFileDownload } from "./useFileDownload";
import { useFileViewerPipeline } from "./useFileViewerPipeline";
import { useFullscreen } from "./useFullscreen";
import { useSelectionLifecycle } from "./useSelectionLifecycle";
import { useStateNotification } from "./useStateNotification";
import { useViewMode } from "./useViewMode";
import { useViewerActions } from "./useViewerActions";
import { useViewerCapabilities } from "./useViewerCapabilities";

/** 由调用方注入 Adapter 集合的文件预览核心组件。 */
export const FileViewerCore: FC<FileViewerCoreProps> = ({
  adapters,
  annotations = [],
  capabilities,
  className,
  fullscreen,
  onFullscreenChange,
  loadingFallback,
  locale,
  onAdmission,
  onDownload,
  onError,
  onSelectionChange,
  onStateChange,
  onViewModeChange,
  resources,
  slots,
  source,
  style,
  toolbar = true,
  unsupportedFallback,
  viewMode,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const env = useEnvCapabilities();
  const resolvedLocale = useResolvedLocale(locale);
  const resolvedTheme = agenticConfig.resolvedTheme;
  const t = useMemo(() => createT(resolvedLocale), [resolvedLocale]);
  const [workState, setWorkState] = useState<WorkState>({ state: "idle" });
  const [viewerHandle, setViewerHandle] = useState<ViewerHandle | null>(null);
  const [viewerState, setViewerState] = useState<ViewerState>({});
  const [searchQuery, setSearchQuery] = useState("");
  const actions = useViewerActions({
    workState,
    onError,
    setViewerState,
    setWorkState,
  });
  const fileName = getFileName(source);
  const setReportedViewMode = useCallback(
    (nextViewMode: ViewerViewMode) =>
      setViewerState((current) => ({ ...current, viewMode: nextViewMode })),
    [],
  );
  const { availableViewModes, changeViewMode, currentViewMode } = useViewMode({
    adapter: workState.state === "ready" ? workState.adapter : undefined,
    env,
    fileType:
      workState.state === "ready"
        ? getAdapterFileType(workState.adapter, source)
        : "text",
    onViewModeChange,
    setViewerState: setReportedViewMode,
    viewerState,
    viewMode,
  });
  const emitSelection = useSelectionLifecycle(
    source,
    currentViewMode,
    onSelectionChange,
  );
  const { isFullscreen, toggleFullscreen } = useFullscreen({
    fullscreen,
    onFullscreenChange,
  });
  const registry = useAdapterRegistry(
    adapters,
    env,
    resolvedLocale,
    resolvedTheme,
    emitSelection,
  );

  const pipeline = useFileViewerPipeline({
    env,
    onAdmission,
    onError,
    registry,
    resources,
    retryVersion: actions.retryVersion,
    setSearchQuery,
    setViewerHandle,
    setViewerState,
    setWorkState,
    source,
    workState,
    timeoutDescription: t("fallback.timeout"),
    cancelledDescription: t("fallback.cancelled"),
  });

  useStateNotification(workState.state, onStateChange);

  const { adapterCapabilities, runtimeCapabilities } = useViewerCapabilities({
    availableViewModes,
    capabilities,
    currentViewMode,
    env,
    source,
    viewerHandle,
    workState,
  });
  const download = useFileDownload({
    fileName,
    onDownload,
    onError: actions.handleRendererError,
    source,
    workState,
  });
  const renderContent = () => {
    if (workState.state === "ready") {
      return (
        <FileViewerRenderer
          adapterCapabilities={adapterCapabilities}
          annotations={annotations}
          env={env}
          fileName={fileName}
          slots={slots}
          loadingFallback={loadingFallback}
          onCancelLoading={pipeline.cancelLoading}
          locale={resolvedLocale}
          onRendererError={actions.handleRendererError}
          onViewerStateChange={actions.handleViewerStateChange}
          registerHandle={setViewerHandle}
          setWorkState={setWorkState}
          source={source}
          theme={resolvedTheme}
          viewMode={currentViewMode}
          workState={workState}
        />
      );
    }
    return (
      <FileViewerStateContent
        download={download}
        fileName={fileName}
        loadingFallback={loadingFallback}
        onCancel={actions.cancel}
        onCancelLoading={pipeline.cancelLoading}
        onConfirm={actions.confirm}
        onRetry={actions.retry}
        slots={slots}
        t={t}
        unsupportedFallback={unsupportedFallback}
        workState={workState}
      />
    );
  };

  const supportedViewModes = availableViewModes ?? [];

  return (
    <section
      className={clsx(prefixCls, isFullscreen && "is-fullscreen", className)}
      data-agentic-file-viewer
      data-file-viewer-state={workState.state}
      data-theme={resolvedTheme}
      style={style}
      aria-label={fileName}
      tabIndex={-1}
    >
      {toolbar && (
        <FileViewerToolbar
          capabilities={runtimeCapabilities}
          currentViewMode={currentViewMode}
          download={download}
          isFullscreen={isFullscreen}
          onViewModeChange={changeViewMode}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          setViewerState={setViewerState}
          supportedViewModes={supportedViewModes}
          t={t}
          toggleFullscreen={toggleFullscreen}
          viewerHandle={viewerHandle}
          viewerState={viewerState}
        />
      )}
      <div className={`${prefixCls}__body`}>{renderContent()}</div>
    </section>
  );
};

export default FileViewerCore;
