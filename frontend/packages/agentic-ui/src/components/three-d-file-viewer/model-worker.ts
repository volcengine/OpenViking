/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  ImageBitmapLoader,
  Texture,
  TextureLoader,
  type LoadingManager,
} from "three";
import { parseMeshModel } from "./model-parse";
import { prepareModel } from "./model-geometry";
import { MODEL_LIMITS, modelLimitError, validateModel } from "./model-limits";
import { serializeModel } from "./model-transfer";
import { createModelImageDecoder } from "./model-image-decoder";
import type {
  ModelWorkerRequest,
  ModelWorkerResponse,
} from "./model-worker-protocol";
import type { ThreeDLoaderExtension } from "./types";

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ModelWorkerRequest>) => void) | null;
  postMessage: (
    message: ModelWorkerResponse,
    transfer?: Transferable[],
  ) => void;
};

// OBJ/FBX 默认的 TextureLoader 依赖 DOM；通过 manager 统一使用 Worker 中的 ImageBitmap。
class WorkerTextureLoader extends TextureLoader {
  constructor(
    manager: LoadingManager,
    private failed: (error: Error) => void,
  ) {
    super(manager);
  }
  override load(
    url: string,
    onLoad?: (texture: Texture) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (error: unknown) => void,
  ) {
    const texture = new Texture();
    new ImageBitmapLoader(this.manager)
      .setPath(this.path)
      .setCrossOrigin(this.crossOrigin)
      .setOptions({ imageOrientation: "flipY", premultiplyAlpha: "none" })
      .load(
        url,
        (image) => {
          if (
            image.width > MODEL_LIMITS.textureDimension ||
            image.height > MODEL_LIMITS.textureDimension
          ) {
            const error = modelLimitError();
            image.close();
            this.failed(error);
            onError?.(error);
            return;
          }
          texture.image = image;
          texture.flipY = false;
          texture.needsUpdate = true;
          onLoad?.(texture);
        },
        onProgress,
        onError,
      );
    return texture;
  }
}

scope.onmessage = async ({ data }) => {
  const originalFetch = globalThis.fetch;
  const originalBitmap = globalThis.createImageBitmap;
  let bytes = 0;
  let mainUrl: string | undefined;
  const maxFileBytes = data.maxFileBytes ?? MODEL_LIMITS.fileBytes;
  let resourceFailure: Error | undefined;
  const imageDecoder =
    typeof originalBitmap === "function"
      ? createModelImageDecoder(originalBitmap.bind(globalThis), (error) => {
          resourceFailure ??= error;
        })
      : undefined;
  if (imageDecoder)
    globalThis.createImageBitmap = imageDecoder.createImageBitmap;
  // 在读取主文件、外部 buffers 和贴图时累计限额，未知 Content-Length 也不能绕过。
  globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
    const response = await originalFetch(...args);
    const input = args[0];
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const main = url === mainUrl;
    const responseLimit = main ? maxFileBytes : MODEL_LIMITS.resourceBytes;
    if (
      responseLimit !== false &&
      Number(response.headers.get("content-length")) > responseLimit
    ) {
      await response.body?.cancel();
      resourceFailure = modelLimitError();
      throw resourceFailure;
    }
    if (!response.body) return response;
    const reader = response.body.getReader();
    let responseBytes = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            return;
          }
          if (!main) bytes += next.value.byteLength;
          responseBytes += next.value.byteLength;
          if (
            bytes > MODEL_LIMITS.resourceBytes ||
            (main && maxFileBytes !== false && responseBytes > maxFileBytes)
          ) {
            await reader.cancel();
            resourceFailure = modelLimitError();
            throw resourceFailure;
          }
          controller.enqueue(next.value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  let loaded: Awaited<ReturnType<typeof parseMeshModel>> | undefined;
  try {
    let extendLoader: ThreeDLoaderExtension | undefined;
    if (data.workerLoaderUrl) {
      const module: { default?: ThreeDLoaderExtension } = await import(
        /* webpackIgnore: true */ data.workerLoaderUrl
      );
      if (typeof module.default !== "function")
        throw new Error(
          "3D Worker loader module must export a default function.",
        );
      extendLoader = module.default;
    }
    let ready!: () => void;
    let lastProgress = 0;
    let activeResources = 0;
    let parsed = false;
    const resourcesReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    loaded = await parseMeshModel({
      onMainUrl: (url) => {
        mainUrl = url;
      },
      ...data,
      extendLoader,
      onProgress: (progress) => {
        const now = performance.now();
        if (progress >= 100 || now - lastProgress >= 100) {
          lastProgress = now;
          scope.postMessage({ type: "progress", progress });
        }
      },
      onPhase: (phase) => scope.postMessage({ type: "phase", phase }),
      onWarning: (error) =>
        scope.postMessage({ type: "warning", message: error.message }),
      configureManager: (manager) => {
        const loader = new WorkerTextureLoader(manager, (error) => {
          resourceFailure = error;
        });
        if (data.format === "obj" || data.format === "fbx") {
          const getHandler = manager.getHandler.bind(manager);
          manager.getHandler = (file) => getHandler(file) ?? loader;
        }
        const itemStart = manager.itemStart.bind(manager),
          itemEnd = manager.itemEnd.bind(manager);
        manager.itemStart = (url) => {
          activeResources += 1;
          itemStart(url);
        };
        manager.itemEnd = (url) => {
          itemEnd(url);
          activeResources -= 1;
          if (parsed && !activeResources) ready();
        };
      },
    });
    parsed = true;
    if (!activeResources) ready();
    await resourcesReady;
    if (resourceFailure) throw resourceFailure;
    scope.postMessage({ type: "phase", phase: "preparing" });
    validateModel(loaded.object);
    prepareModel(loaded.object, data.geometry);
    const { packet, transfers } = serializeModel(
      loaded.object,
      loaded.animations,
    );
    scope.postMessage({ type: "loaded", packet }, transfers);
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    const reason = "downloadReason" in error ? error.downloadReason : undefined;
    scope.postMessage({
      type: "error",
      message: error.message,
      downloadReason:
        reason === "3d-security-limit" || reason === "3d-worker-unavailable"
          ? reason
          : undefined,
    });
  } finally {
    loaded?.revoke();
    globalThis.fetch = originalFetch;
    if (imageDecoder) {
      // 保留已关闭的入口，避免错误后的迟到资源回调重新绕过预算。
      // 每个 Worker 只处理当前任务，随后由客户端终止。
      imageDecoder.dispose();
    }
  }
};
