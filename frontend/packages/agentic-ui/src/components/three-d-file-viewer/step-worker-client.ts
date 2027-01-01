/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  modelLimitError,
  STEP_BYTES,
  workerUnavailableError,
} from "./model-limits";
import type { ModelLoadPhase } from "./model-loading";
import {
  closeModelImages,
  deserializeModel,
  type ModelPacket,
} from "./model-transfer";
import type {
  ModelWorkerRequest,
  ModelWorkerResponse,
} from "./model-worker-protocol";
import type { Loaded3DModel } from "./model-loader";
import type { ThreeDFileSource, ThreeDGeometryOptions } from "./types";

const stepWorkerUrl = new URL(
  "../../../step/prebuilt/ov-cad.js",
  import.meta.url,
).href;

export const loadStepModelInWorker = async (options: {
  source: ThreeDFileSource;
  maxFileBytes?: number | false;
  geometry?: ThreeDGeometryOptions;
  signal?: AbortSignal;
  onPhase?: (phase: ModelLoadPhase) => void;
  onProgress?: (progress: number) => void;
  onWarning?: (warning: Error) => void;
}): Promise<Loaded3DModel> => {
  options.signal?.throwIfAborted();
  if (typeof Worker !== "function") throw workerUnavailableError();
  const cap = options.maxFileBytes;
  const maxFileBytes =
    cap === undefined || cap === false ? STEP_BYTES : Math.min(STEP_BYTES, cap);
  const sourceBytes =
    typeof options.source === "string" ? 0 : options.source.size;
  if (sourceBytes > maxFileBytes) throw modelLimitError();

  const baseUrl =
    typeof document !== "undefined"
      ? document.baseURI
      : globalThis.location?.href;
  const source =
    typeof options.source === "string"
      ? new URL(options.source, baseUrl).href
      : options.source;

  let bootstrap: string | undefined;
  let worker: Worker;
  try {
    const origin = globalThis.location?.origin;
    if (origin && new URL(stepWorkerUrl).origin !== origin) {
      bootstrap = URL.createObjectURL(
        new Blob([`importScripts(${JSON.stringify(stepWorkerUrl)});`], {
          type: "text/javascript",
        }),
      );
    }
    worker = new Worker(bootstrap ?? stepWorkerUrl);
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
        45_000,
      );
      cleanup = () => {
        clearTimeout(timer);
        worker.removeEventListener("error", failed);
        worker.removeEventListener("messageerror", unreadable);
        worker.removeEventListener("message", receive);
        options.signal?.removeEventListener("abort", abort);
      };
      worker.postMessage({
        source,
        maxFileBytes,
        format: "step",
        resources: [],
        resourcePolicy: "provided-only",
        geometry: options.geometry ?? {},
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
    format: "step",
    prepared: true,
    revoke: () => {
      if (!released) {
        released = true;
        closeModelImages(packet);
      }
    },
  };
};
