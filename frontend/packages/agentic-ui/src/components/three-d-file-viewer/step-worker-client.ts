/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { GeometryKernelImportResult } from "@file-viewer/geometry-engine";
import type { ModelLoadPhase } from "./model-loading";
import type { ThreeDFileSource } from "./types";

const wasmUrl = new URL("./assets/occt-import-js.wasm", import.meta.url).href;
const runtimeUrl = new URL("./assets/occt-import-js.js", import.meta.url).href;
const workerUrl = new URL("./assets/step-worker.js", import.meta.url).href;
const TIMEOUT_MS = 120_000;

export const workerUnavailable = (cause?: unknown) =>
  Object.assign(
    new Error("当前环境无法预览此 3D 文件，请下载后查看。", { cause }),
    {
      downloadReason: "3d-worker-unavailable" as const,
    },
  );

const previewLimit = (message: string) =>
  Object.assign(new Error(message), {
    downloadReason: "3d-security-limit" as const,
  });

interface WorkerResponse {
  phase?: ModelLoadPhase;
  progress?: number;
  result?: GeometryKernelImportResult;
  error?: string;
  reason?: "unavailable" | "limit" | "corrupt" | "network";
}

/** Blob 在 Worker 内读取，避免主线程 arrayBuffer() 和 SDK 的整份 slice()。 */
export const importStepGeometry = (
  source: ThreeDFileSource,
  options: {
    maxFileBytes?: number | false;
    signal?: AbortSignal;
    onPhase?: (phase: ModelLoadPhase) => void;
    onProgress?: (progress: number) => void;
  } = {},
): Promise<GeometryKernelImportResult> =>
  new Promise((resolve, reject) => {
    const { signal } = options;
    let worker: Worker | undefined;
    let bridgeUrl: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let phase: ModelLoadPhase = "reading";
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      worker?.terminate();
      if (bridgeUrl) URL.revokeObjectURL(bridgeUrl);
      action();
    };
    const onAbort = () =>
      finish(() =>
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError")),
      );
    const resetTimeout = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          finish(() =>
            reject(previewLimit("STEP 加载或解析超时，请下载后查看。")),
          ),
        TIMEOUT_MS,
      );
    };
    try {
      signal?.throwIfAborted();
      if (typeof Worker !== "function") throw workerUnavailable();
      if (
        globalThis.location?.origin &&
        new URL(workerUrl).origin !== globalThis.location.origin
      ) {
        bridgeUrl = URL.createObjectURL(
          new Blob([`importScripts(${JSON.stringify(workerUrl)});`], {
            type: "text/javascript",
          }),
        );
      }
      worker = new Worker(bridgeUrl ?? workerUrl);
      worker.addEventListener("error", (event) =>
        finish(() => reject(workerUnavailable(new Error(event.message)))),
      );
      worker.addEventListener("messageerror", () =>
        finish(() => reject(workerUnavailable())),
      );
      worker.addEventListener(
        "message",
        (event: MessageEvent<WorkerResponse>) => {
          if (settled) return;
          const message = event.data;
          if (message.error) {
            const error = message.error;
            finish(() =>
              reject(
                message.reason === "unavailable"
                  ? workerUnavailable(new Error(error))
                  : message.reason === "limit"
                    ? previewLimit(error)
                    : new Error(error),
              ),
            );
          } else if (message.result) {
            finish(() => resolve(message.result!));
          } else if (message.phase) {
            if (message.phase !== phase) {
              phase = message.phase;
              resetTimeout();
            }
            try {
              options.onPhase?.(message.phase);
              if (message.progress !== undefined)
                options.onProgress?.(message.progress);
            } catch (error) {
              finish(() => reject(error));
            }
          }
        },
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      resetTimeout();
      const input =
        typeof source === "string"
          ? new URL(
              source,
              globalThis.document?.baseURI ?? globalThis.location?.href,
            ).href
          : source;
      worker.postMessage({
        format: "step",
        source: input,
        maxFileBytes: options.maxFileBytes ?? 80 * 1024 * 1024,
        runtimeUrl,
        wasmUrl,
      });
    } catch (error) {
      finish(() =>
        reject(signal?.aborted ? signal.reason : workerUnavailable(error)),
      );
    }
  });
