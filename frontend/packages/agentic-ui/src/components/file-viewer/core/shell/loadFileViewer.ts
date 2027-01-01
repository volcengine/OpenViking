/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Dispatch, SetStateAction } from "react";

import type { EnvCapabilities } from "../../shared";
import type { AdapterRegistry } from "../router";
import {
  ResourceNetworkError,
  ResolvedContent,
  ResolvedReference,
  resolveCompanionResources,
  resolveSource,
  applyReadLimits,
} from "../resource";
import { routeFile } from "../router";
import type {
  FileAdapter,
  FileViewerCoreProps,
  RenderAdmission,
  Admission,
  PreviewProgress,
} from "../types";
import type { PreviewTask } from "./preview-task";
import { assessFile } from "./assessFile";
import {
  disposeResources,
  getDownloadReason,
  getDownloadDescription,
  getFileName,
  isAbort,
  toFileViewerError,
} from "./helpers";
import type { WorkState } from "./state";

interface Options {
  confirmation?: { confirmed: boolean };
  task?: PreviewTask;
  reportProgress?: (progress: PreviewProgress) => void;
  onTimeout?: () => void;
  env: EnvCapabilities;
  isActive: () => boolean;
  onAdmission: FileViewerCoreProps["onAdmission"];
  onError: FileViewerCoreProps["onError"];
  onDisposeError?: FileViewerCoreProps["onError"];
  registry: AdapterRegistry;
  resources: FileViewerCoreProps["resources"];
  setWorkState: Dispatch<SetStateAction<WorkState>>;
  signal: AbortSignal;
  source: FileViewerCoreProps["source"];
}

export type DisposePrepared = () => void;

const createPreparedDisposer = (
  dispose: NonNullable<FileAdapter["disposePrepared"]>,
  prepared: unknown,
  onError: FileViewerCoreProps["onError"],
): DisposePrepared => {
  let disposed = false;
  let value = prepared;
  return () => {
    if (disposed) return;
    disposed = true;
    const owned = value;
    value = undefined;
    const reportDisposeError = (cause: unknown) => {
      onError?.(toFileViewerError("render", cause));
    };
    try {
      void Promise.resolve(dispose(owned)).catch(reportDisposeError);
    } catch (cause) {
      reportDisposeError(cause);
    }
  };
};

const resolveForAdapter = (
  current: ResolvedContent | ResolvedReference,
  source: FileViewerCoreProps["source"],
  mode: "content-based" | "reference-based",
  signal: AbortSignal,
) => {
  if (mode === "content-based" && current instanceof ResolvedReference) {
    current.dispose();
    return new ResolvedContent(source, { signal });
  }
  if (mode === "reference-based" && current instanceof ResolvedContent) {
    current.dispose();
    return new ResolvedReference(source, { signal });
  }
  return current;
};

// 确认暂停当前任务，保留同一个响应和资源；切换 source 会取消这个等待。
const awaitConfirmation = (
  state: Omit<Extract<WorkState, { state: "confirm" }>, "continuePreview">,
  signal: AbortSignal,
  setWorkState: Options["setWorkState"],
) =>
  new Promise<boolean>((resolve) => {
    const aborted = () => finish(false);
    const finish = (confirmed: boolean) => {
      signal.removeEventListener("abort", aborted);
      resolve(confirmed);
    };
    if (signal.aborted) {
      resolve(false);
      return;
    }
    signal.addEventListener("abort", aborted, { once: true });
    setWorkState({ ...state, continuePreview: finish });
  });

export const loadFileViewer = async ({
  confirmation,
  task,
  reportProgress,
  onTimeout,
  env,
  isActive,
  onAdmission,
  onError,
  onDisposeError = onError,
  registry,
  resources,
  setWorkState,
  signal,
  source,
}: Options) => {
  let main: ResolvedContent | ResolvedReference | undefined;
  let companions: Map<string, ResolvedContent> | undefined;
  let disposePrepared: DisposePrepared | undefined;
  try {
    // Covers routing reads, runtime loading, assessment and preparation,
    // independently of an adapter's optional byte budgets.
    if (onTimeout) task?.startDeadline(120_000, onTimeout);
    const initialMode =
      source.mode === "reference" ? "reference-based" : "content-based";
    main = resolveSource(source, initialMode, { signal });
    companions = resolveCompanionResources(resources, { signal });
    task?.track(main, companions);
    const route = await routeFile({
      content: main instanceof ResolvedContent ? main : undefined,
      registry,
      source,
    });
    if (!isActive()) return;
    if (!route) {
      main.dispose();
      main = resolveSource(source, initialMode, { signal });
      setWorkState({
        main,
        reason: "unsupported",
        resources: companions,
        state: "unsupported",
      });
      return;
    }

    const { adapter } = route;
    main = resolveForAdapter(main, source, adapter.mode, signal);
    task?.track(main, companions);
    if (adapter.readLimits)
      applyReadLimits(main, companions, adapter.readLimits);
    setWorkState({ state: "loading" });
    const module = await adapter.load({
      fileName: getFileName(source),
      signal,
      ...(reportProgress ? { reportProgress } : {}),
    });
    if (!isActive()) return;

    const requestConfirmation = async (
      state: Omit<Extract<WorkState, { state: "confirm" }>, "continuePreview">,
    ) => {
      task?.clearDeadline();
      const accepted = await awaitConfirmation(state, signal, setWorkState);
      if (accepted && isActive() && onTimeout)
        task?.startDeadline(120_000, onTimeout);
      return accepted;
    };
    let admission: RenderAdmission | undefined;
    if (adapter.mode === "content-based") {
      const content = main as ResolvedContent;
      let confirmed = confirmation?.confirmed ?? false;
      while (true) {
        setWorkState({ state: "assessing" });
        const assessedSize = (await content.getMeta()).fileSize;
        const assessment: Admission = await assessFile({
          adapter,
          content,
          env,
          source,
        });
        onAdmission?.(assessment);
        if (!isActive()) return;
        if (
          assessment.mode === "download" ||
          (assessment.mode === "confirm" &&
            !confirmed &&
            !(await requestConfirmation({
              admission: assessment,
              adapter,
              main: content,
              resources: companions,
              state: "confirm",
            })))
        ) {
          if (!isActive()) return;
          content.dispose();
          disposeResources(companions);
          // 下载是新的显式动作，不能继续使用已取消的预览流。
          setWorkState({
            main: new ResolvedContent(source, { signal }),
            reason: assessment.reason,
            description: assessment.description,
            state: "unsupported",
          });
          return;
        }
        if (assessment.mode === "confirm") {
          confirmed = true;
          if (confirmation) confirmation.confirmed = true;
        }
        if (!isActive()) return;
        setWorkState({ state: "preparing" });
        if (assessment.mode === "partial") {
          content.setPreviewLimit(assessment.limit.bytes);
          admission = assessment;
          break;
        }
        const blob = await content.getBlob();
        if (!isActive()) return;
        // 响应头可缺失、被压缩或不准确；实际大小变化时必须重新准入，不能绕过硬上限。
        if (blob.size !== assessedSize) continue;
        admission =
          assessment.mode === "confirm" ? { mode: "full" } : assessment;
        break;
      }
    }

    let prepared: unknown;
    if (adapter.prepare) {
      setWorkState({ state: "preparing" });
      prepared = await adapter.prepare(main, {
        admission,
        resources: companions,
        signal,
        ...(reportProgress ? { reportProgress } : {}),
      });
      if (adapter.disposePrepared) {
        disposePrepared = createPreparedDisposer(
          adapter.disposePrepared,
          prepared,
          onDisposeError,
        );
        task?.ownPrepared(disposePrepared);
      }
      if (!isActive()) {
        disposePrepared?.();
        return;
      }
    }
    setWorkState({
      Component: module.Component,
      adapter,
      admission,
      main,
      mode: adapter.mode,
      prepared,
      resources: companions,
      state: "ready",
      ...(task ? { task } : {}),
    });
    return disposePrepared;
  } catch (cause) {
    disposePrepared?.();
    if (!isActive() || isAbort(cause)) return;
    main?.dispose();
    disposeResources(companions);
    const reason = getDownloadReason(cause);
    if (reason) {
      setWorkState({
        main: resolveSource(
          source,
          source.mode === "reference" ? "reference-based" : "content-based",
          { signal },
        ),
        reason,
        description: getDownloadDescription(cause),
        state: "unsupported",
      });
      return;
    }
    const error = toFileViewerError(
      cause instanceof ResourceNetworkError ? "network" : "render",
      cause,
    );
    setWorkState({ error, state: "error" });
    onError?.(error);
  } finally {
    task?.clearDeadline();
  }
};
