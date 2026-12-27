/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  type Dispatch,
  type FC,
  type SetStateAction,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  useState,
} from "react";

import type { EnvCapabilities } from "../../shared";
import type { FileViewerLocale } from "../../types";
import type { DownloadReason, ResolvedCapabilities } from "../capabilities";
import {
  advancePreviewProgress,
  INITIAL_RENDER_PROGRESS,
} from "../loading-progress";
import { ResolvedContent, ResolvedReference } from "../resource";
import type {
  FileViewerCoreProps,
  FileViewerSlots,
  PreviewProgress,
  ResolvedTheme,
  ViewerHandle,
  ViewerState,
  ViewerViewMode,
} from "../types";
import { getAdapterFileType, getEffectiveViewMode } from "./helpers";
import type { ReadyWorkState, WorkState } from "./state";
import { useConfig } from "../../../config-provider";
import { createT } from "../../shared";
import { FileViewerLoading } from "./FileViewerLoading";
import { FileViewerRendererBoundary } from "./FileViewerRendererBoundary";

interface Props {
  adapterCapabilities: ResolvedCapabilities;
  annotations: NonNullable<FileViewerCoreProps["annotations"]>;
  env: EnvCapabilities;
  fileName?: string;
  slots?: FileViewerSlots;
  loadingFallback?: FileViewerCoreProps["loadingFallback"];
  onCancelLoading: () => void;
  locale: FileViewerLocale;
  onRendererError: (cause: unknown) => void;
  onViewerStateChange: (state: Partial<ViewerState>) => void;
  registerHandle: Dispatch<SetStateAction<ViewerHandle | null>>;
  setWorkState: Dispatch<SetStateAction<WorkState>>;
  source: FileViewerCoreProps["source"];
  theme: ResolvedTheme;
  /** 由 Core 解析后的当前视图模式。 */
  viewMode?: ViewerViewMode;
  workState: ReadyWorkState;
}

export const FileViewerRenderer: FC<Props> = ({
  adapterCapabilities,
  annotations,
  env,
  fileName,
  slots,
  loadingFallback,
  onCancelLoading,
  locale,
  onRendererError,
  onViewerStateChange,
  registerHandle,
  setWorkState,
  source,
  theme,
  viewMode,
  workState,
}) => {
  const { Component } = workState;
  const prefixCls = useConfig().getPrefixCls("file-viewer");
  const t = useMemo(() => createT(locale), [locale]);
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState<PreviewProgress>({
    phase: "render",
    label: t("loading.preparing"),
    value: Math.max(INITIAL_RENDER_PROGRESS, workState.progress?.value ?? 0),
    estimated: true,
  });
  const reported = useRef(false);
  const completed = useRef(false);
  const latestProgress = useRef<PreviewProgress | undefined>(progress);
  const onLoadingChange = useCallback(
    (next: PreviewProgress | null) => {
      if (workState.task && !workState.task.isActive()) return;
      reported.current = true;
      if (next === null) {
        completed.current = true;
        setLoading(false);
        return;
      }
      if (completed.current) {
        // A later user action starts a new operation after the initial preview.
        completed.current = false;
        latestProgress.current = undefined;
      }
      latestProgress.current = advancePreviewProgress(
        latestProgress.current,
        next,
        "render",
      );
      setProgress(latestProgress.current);
      setLoading(true);
    },
    [workState.task],
  );
  useEffect(() => {
    // Existing custom renderers remain ready on mount unless they report loading.
    if (!reported.current) {
      completed.current = true;
      setLoading(false);
    }
  }, []);
  const fileType = getAdapterFileType(workState.adapter, source);
  const task = workState.task;
  const fallbackToDownload = useCallback(
    (reason: DownloadReason, details?: { description?: string }) => {
      if (task && !task.isActive()) return;
      task?.stop();
      registerHandle(null);
      setWorkState({
        state: "unsupported",
        reason,
        description: details?.description,
      });
    },
    [registerHandle, setWorkState, task],
  );
  const reportError = useCallback(
    (cause: unknown) => {
      if (task && !task.isActive()) return;
      task?.stop();
      registerHandle(null);
      onRendererError(cause);
    },
    [onRendererError, registerHandle, task],
  );
  const reportState = useCallback(
    (state: Partial<ViewerState>) => {
      if (!task || task.isActive()) onViewerStateChange(state);
    },
    [onViewerStateChange, task],
  );
  const registerTaskHandle = useCallback(
    (handle: ViewerHandle | null) => {
      if (!task || task.isActive()) registerHandle(handle);
    },
    [registerHandle, task],
  );
  const matchingAnnotations = useMemo(
    () =>
      annotations.filter(
        (annotation) =>
          annotation.fileType === fileType &&
          (annotation.viewMode === undefined ||
            annotation.viewMode === viewMode),
      ),
    [annotations, fileType, viewMode],
  );
  const baseProps = {
    active: true,
    annotations: matchingAnnotations,
    capabilities: adapterCapabilities,
    env,
    fallbackToDownload,
    fileName,
    fileType,
    locale,
    onViewerStateChange: reportState,
    onLoadingChange,
    registerHandle: registerTaskHandle,
    reportError,
    resources: workState.resources,
    theme,
    viewMode,
  };

  return (
    <div className={`${prefixCls}__render-stage`}>
      <div
        className={`${prefixCls}__render-content`}
        aria-hidden={loading || undefined}
        inert={loading || undefined}
        style={{ visibility: loading ? "hidden" : undefined }}
      >
        <FileViewerRendererBoundary onError={reportError}>
          {workState.mode === "content-based" ? (
            <Component
              {...baseProps}
              admission={workState.admission ?? { mode: "full" }}
              content={workState.main as ResolvedContent}
              mode="content-based"
              prepared={workState.prepared}
            />
          ) : (
            <Component
              {...baseProps}
              mode="reference-based"
              prepared={workState.prepared}
              reference={workState.main as ResolvedReference}
            />
          )}
        </FileViewerRendererBoundary>
      </div>
      {loading && (
        <div className={`${prefixCls}__loading-overlay`}>
          <FileViewerLoading
            fileName={fileName}
            state="preparing"
            progress={progress}
            onCancel={onCancelLoading}
            loadingFallback={loadingFallback}
            slots={slots}
            t={t}
          />
        </div>
      )}
    </div>
  );
};
