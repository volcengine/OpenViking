/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  MODEL_LIMITS,
  modelLimitError,
  workerUnavailableError,
} from "./model-limits";
import {
  closeModelImages,
  deserializeModel,
  type ModelPacket,
} from "./model-transfer";
import type {
  ModelWorkerRequest,
  ModelWorkerResponse,
} from "./model-worker-protocol";
import type { ModelLoadPhase } from "./model-loading";
import type { ThreeDLoaderExtension } from "./types";

import { getStepWorker, STEP_BYTES } from "../file-viewer/adapters/step";
const meshWorkerUrl = new URL("./assets/model-worker.js", import.meta.url).href;

export const loadMeshModelInWorker = async (
  options: Omit<
    ModelWorkerRequest,
    "resources" | "resourcePolicy" | "geometry"
  > & {
    resources?: ModelWorkerRequest["resources"];
    resourcePolicy?: ModelWorkerRequest["resourcePolicy"];
    geometry?: ModelWorkerRequest["geometry"];
    signal?: AbortSignal;
    extendLoader?: ThreeDLoaderExtension;
    onPhase?: (phase: ModelLoadPhase) => void;
    onProgress?: (progress: number) => void;
    onWarning?: (warning: Error) => void;
  },
) => {
  options.signal?.throwIfAborted();
  if (typeof Worker !== "function") throw workerUnavailableError();
  if (options.extendLoader)
    throw workerUnavailableError(
      new Error(
        "extendLoader cannot cross Worker boundaries; use workerLoaderUrl instead.",
      ),
    );
  if (
    (typeof options.source === "string" &&
      options.source.length > MODEL_LIMITS.metadataBytes) ||
    (options.resources?.length ?? 0) > MODEL_LIMITS.textures * 8
  )
    throw modelLimitError();
  const step = options.format === "step";
  const workerUrl = step ? getStepWorker() : meshWorkerUrl;
  if (!workerUrl) throw workerUnavailableError();
  const cap = options.maxFileBytes ?? MODEL_LIMITS.fileBytes;
  const maxFileBytes = step ? Math.min(STEP_BYTES, cap === false ? STEP_BYTES : cap) : cap;
  const sourceBytes =
    typeof options.source === "string" ? 0 : options.source.size;
  if (
    (maxFileBytes !== false && sourceBytes > maxFileBytes) ||
    (options.resources ?? []).reduce((sum, file) => sum + file.size, 0) >
      MODEL_LIMITS.resourceBytes
  )
    throw modelLimitError();
  // fetch 在 Worker 中以脚本地址为基准；先保留页面 URL 和 <base> 的解析语义。
  const baseUrl =
    typeof document !== "undefined"
      ? document.baseURI
      : globalThis.location?.href;
  const source =
    typeof options.source === "string"
      ? new URL(options.source, baseUrl).href
      : options.source;
  const workerLoaderUrl = options.workerLoaderUrl
    ? new URL(options.workerLoaderUrl, baseUrl).href
    : undefined;
  let bootstrap: string | undefined;
  let worker: Worker;
  try {
    const origin = globalThis.location?.origin;
    if (origin && new URL(workerUrl).origin !== origin) {
      bootstrap = URL.createObjectURL(
        new Blob([`importScripts(${JSON.stringify(workerUrl)});`], {
          type: "text/javascript",
        }),
      );
    }
    worker = new Worker(bootstrap ?? workerUrl);
  } catch (error) {
    if (bootstrap) URL.revokeObjectURL(bootstrap);
    throw workerUnavailableError(error);
  }
  let packet: ModelPacket;
  let cleanup: (() => void) | undefined;
  try {
    packet = await new Promise<ModelPacket>((resolve, reject) => {
      const abort = () =>
        reject(
          options.signal?.reason ?? new DOMException("Aborted", "AbortError"),
        );
      const failed = (event: ErrorEvent) =>
        reject(workerUnavailableError(new Error(event.message)));
      const unreadable = () => reject(workerUnavailableError());
      const receive = (event: MessageEvent<ModelWorkerResponse>) => {
        try {
          const message = event.data;
          switch (message.type) {
            case "progress":
              options.onProgress?.(message.progress);
              break;
            case "phase":
              options.onPhase?.(message.phase);
              break;
            case "warning":
              options.onWarning?.(new Error(message.message));
              break;
            case "loaded":
              if (options.signal?.aborted) {
                closeModelImages(message.packet);
                abort();
              } else resolve(message.packet);
              break;
            case "error":
              reject(
                Object.assign(new Error(message.message), {
                  downloadReason: message.downloadReason,
                }),
              );
              break;
          }
        } catch (error) {
          reject(error);
        }
      };
      worker.addEventListener("error", failed);
      worker.addEventListener("messageerror", unreadable);
      worker.addEventListener("message", receive);
      options.signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(
        () => reject(new Error("3D model parsing timed out.")),
        step ? 45_000 : 120_000,
      );
      const done = () => {
        clearTimeout(timer);
        worker.removeEventListener("error", failed);
        worker.removeEventListener("messageerror", unreadable);
        worker.removeEventListener("message", receive);
        options.signal?.removeEventListener("abort", abort);
      };
      // 清理与 promise 同步关联，完成、错误和取消都收敛到外层 finally。
      cleanup = done;
      worker.postMessage({
        source,
        maxFileBytes,
        format: options.format,
        resources: step ? [] : options.resources ?? [],
        resourcePolicy: options.resourcePolicy ?? "allow-external",
        geometry: options.geometry ?? {},
        workerLoaderUrl: step ? undefined : workerLoaderUrl,
      } satisfies ModelWorkerRequest);
    });
  } finally {
    cleanup?.();
    worker.terminate();
    if (bootstrap) URL.revokeObjectURL(bootstrap);
  }
  const restored = await deserializeModel(packet, options.signal);
  let released = false;
  return {
    ...restored,
    format: options.format,
    prepared: true,
    revoke: () => {
      if (!released) {
        released = true;
        closeModelImages(packet);
      }
    },
  };
};
