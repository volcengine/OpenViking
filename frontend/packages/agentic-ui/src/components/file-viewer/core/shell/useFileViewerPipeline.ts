/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
} from "react";
import type { EnvCapabilities } from "../../shared";
import { advancePreviewProgress } from "../loading-progress";
import type { AdapterRegistry } from "../router";
import type {
  FileViewerCoreProps,
  PreviewProgress,
  ViewerHandle,
  ViewerState,
} from "../types";
import { isAbort, isSupportedFileSource, toFileViewerError } from "./helpers";
import { loadFileViewer } from "./loadFileViewer";
import { PreviewTask } from "./preview-task";
import type { WorkState } from "./state";

interface Options {
  env: EnvCapabilities;
  onAdmission: FileViewerCoreProps["onAdmission"];
  onError: FileViewerCoreProps["onError"];
  registry: AdapterRegistry;
  resources: FileViewerCoreProps["resources"];
  retryVersion: number;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  setViewerHandle: Dispatch<SetStateAction<ViewerHandle | null>>;
  setViewerState: Dispatch<SetStateAction<ViewerState>>;
  setWorkState: Dispatch<SetStateAction<WorkState>>;
  source: FileViewerCoreProps["source"];
  workState: WorkState;
  timeoutDescription: string;
  cancelledDescription: string;
}

const loading = (
  state: WorkState,
): state is Extract<
  WorkState,
  { state: "idle" | "resolving" | "loading" | "assessing" | "preparing" }
> =>
  ["idle", "resolving", "loading", "assessing", "preparing"].includes(
    state.state,
  );

export const useFileViewerPipeline = ({
  env,
  onAdmission,
  onError,
  registry,
  resources,
  retryVersion,
  setSearchQuery,
  setViewerHandle,
  setViewerState,
  setWorkState,
  source,
  workState,
  timeoutDescription,
  cancelledDescription,
}: Options) => {
  const confirmation = useRef({ source, confirmed: false });
  const current = useRef<PreviewTask | null>(null);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const callbacks = useRef({ onAdmission, onError });
  callbacks.current = { onAdmission, onError };

  const cancelLoading = useCallback(() => {
    const task = current.current;
    if (!task?.isActive()) return;
    task.stop();
    setWorkState({
      state: "unsupported",
      reason: "preview-cancelled",
      description: cancelledDescription,
    });
  }, [setWorkState, cancelledDescription]);

  useEffect(() => {
    if (workState.state === "ready") current.current?.clearDeadline();
    if (workState.state !== "unsupported" && workState.state !== "error")
      return;
    if (
      workState.state === "unsupported" &&
      workState.reason === "preview-cancelled"
    )
      confirmation.current.confirmed = false;
    current.current?.release();
    setViewerHandle(null);
    setViewerState({});
    setSearchQuery("");
  }, [workState, setViewerHandle, setViewerState, setSearchQuery]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryVersion explicitly creates a fresh task.
  useEffect(() => {
    if (confirmation.current.source !== source)
      confirmation.current = { source, confirmed: false };
    const task: PreviewTask = new PreviewTask(
      () => current.current === task && sourceRef.current === source,
    );
    current.current = task;
    setSearchQuery("");
    setViewerHandle(null);
    setViewerState({});
    let progress: PreviewProgress | undefined;
    const update: Dispatch<SetStateAction<WorkState>> = (next) => {
      if (!task.isActive()) return;
      setWorkState((previous) => {
        if (!task.isActive()) return previous;
        const value = typeof next === "function" ? next(previous) : next;
        return (loading(value) || value.state === "ready") && progress
          ? { ...value, progress }
          : value;
      });
    };
    const reportProgress = (next: PreviewProgress) => {
      if (!task.isActive()) return;
      progress = advancePreviewProgress(progress, next, "prepare");
      update((previous) =>
        loading(previous) ? { ...previous, progress } : previous,
      );
    };
    if (!isSupportedFileSource(source)) {
      update({ reason: "unsupported", state: "unsupported" });
    } else {
      update({ state: "resolving" });
      queueMicrotask(() => {
        if (!task.isActive()) return;
        void loadFileViewer({
          confirmation: confirmation.current,
          env,
          isActive: task.isActive,
          onAdmission: (value) => {
            if (task.isActive()) callbacks.current.onAdmission?.(value);
          },
          onError: (value) => {
            if (task.isActive()) callbacks.current.onError?.(value);
          },
          onDisposeError: (value) => callbacks.current.onError?.(value),
          registry,
          resources,
          setWorkState: update,
          signal: task.controller.signal,
          source,
          task,
          reportProgress,
          onTimeout: () => {
            task.stop();
            setWorkState({
              state: "unsupported",
              reason: "preview-timeout",
              description: timeoutDescription,
            });
          },
        })
          .then((dispose) => {
            if (dispose) task.ownPrepared(dispose);
          })
          .catch((cause) => {
            if (!task.isActive() || isAbort(cause)) return;
            const error = toFileViewerError("render", cause);
            update({ error, state: "error" });
            callbacks.current.onError?.(error);
          });
      });
    }
    return () => {
      task.stop();
      // Deletion effects release renderer-owned objects before prepared assets.
      queueMicrotask(task.release);
      if (current.current === task) current.current = null;
    };
  }, [env, registry, resources, retryVersion, source, timeoutDescription]);

  return { cancelLoading };
};
