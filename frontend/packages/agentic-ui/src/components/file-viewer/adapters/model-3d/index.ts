/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { createElement } from "react";

import type { ContentRendererProps, Prepared3DModel } from "../../core/types";
import {
  createFileSizePolicy,
  MIB,
  type AdapterFileSizeOptions,
} from "../../core/gate";
import { getStepWorker, isStep, STEP_BYTES } from "../step";
import { defineAdapter } from "../../core/defineAdapter";
import { isStepHeader, sniff3D } from "./sniff";

export { isStepHeader, sniff3D };

const detectFormat = (
  head: Uint8Array,
  fileName?: string,
): Prepared3DModel["format"] => {
  const detected = sniff3D(head, { fileName });
  if (detected) return detected;
  throw Object.assign(new Error("Unrecognized 3D format"), {
    downloadReason: "corrupt-or-unsupported-3d" as const,
  });
};

/** model-3d 文件大小与子格式配置。 */
export interface Model3DAdapterOptions {
  /** 显示适配、旋转、线框、网格与坐标轴工具；默认 true，独立于 Core 公共工具栏。 */
  showToolbar?: boolean;
  fileSize?: AdapterFileSizeOptions<
    "gltf" | "glb" | "obj" | "fbx" | "step" | "stp"
  >;
}

/** 创建 3D 模型 Adapter，复用同包 ThreeDFileViewer 且禁止隐式外链资源。 */
export const model3d = defineAdapter<Model3DAdapterOptions, Prepared3DModel>(
  (options = {}) => {
    const fileSizePolicy = createFileSizePolicy(
      ["gltf", "glb", "obj", "fbx", "step", "stp"] as const,
      { softBytes: 40 * MIB, hardBytes: 80 * MIB },
      options.fileSize,
      undefined,
      {
        "model/gltf-binary": "glb",
        "model/gltf+json": "gltf",
        "model/obj": "obj",
        "model/step": "step",
        "application/step": "step",
        "application/x-step": "step",
      },
    );
    return () => ({
      assess: async (content, ctx) => {
        const step = isStep(ctx.fileName, ctx.mimeType) || /^ste?p$/.test(ctx.fileType);
        if (!step) return fileSizePolicy.assess(content, ctx);
        if (!getStepWorker()) return { mode: "download", reason: "unsupported" };
        const { hardBytes, softBytes } = fileSizePolicy.resolve(ctx);
        const hard = typeof hardBytes === "number" ? Math.min(hardBytes, STEP_BYTES) : STEP_BYTES;
        if (ctx.size !== undefined && ctx.size > hard)
          return { mode: "download", reason: "3d-security-limit" };
        // Enforce the cap before reading even the first chunk of an unknown-size URL.
        content.setReadLimit(hard);
        if (typeof softBytes === "number" && softBytes < hard) {
          const length = ctx.size ?? (await content.getHeadBytes(softBytes + 1)).byteLength;
          if (length > softBytes) return { mode: "confirm", reason: "oversized" };
        }
        return { mode: "full" };
      },
      load: async () => {
        const { ModelThreeDViewer } = await import("./ModelThreeDViewer");
        return {
          Component: (props: ContentRendererProps<Prepared3DModel>) =>
            createElement(ModelThreeDViewer, {
              ...props,
              showToolbar: options.showToolbar ?? true,
            }),
        };
      },
      match: {
        extensions: ["gltf", "glb", "obj", "fbx", "step", "stp"],
        fileTypes: ["3d", "step", "stp"],
        mimeTypes: [
          "model/gltf-binary",
          "model/gltf+json",
          "model/obj",
          "model/step",
          "application/step",
          "application/x-step",
        ],
        sniff: (head, ctx) => {
          const format = sniff3D(head, ctx);
          return format !== null && format !== "step";
        },
      },
      mode: "content-based",
      name: "model3d",
      prepare: async (source, ctx): Promise<Prepared3DModel> => {
        if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");
        const content = source as import("../../core/resource").ResolvedContent;
        const [head, blob, meta] = await Promise.all([
          content.getHeadBytes(4096),
          content.getBlob(),
          content.getMeta(),
        ]);
        if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");

        const format = detectFormat(head, meta.fileName);
        if ((format === "step" || isStep(meta.fileName, meta.mimeType)) &&
          (format !== "step" || !getStepWorker() || blob.size > STEP_BYTES ||
           !isStepHeader(head))) {
          throw Object.assign(new Error("Invalid STEP source"), {
            downloadReason: "corrupt-or-unsupported-3d",
          });
        }
        const fileName = meta.fileName ?? `model.${format}`;
        const mainFile = new File([blob], fileName, {
          type: blob.type || "application/octet-stream",
        });

        const resourceFiles: File[] = [];
        for (const [key, resolved] of format === "step" ? [] : ctx.resources) {
          const resourceBlob = await resolved.getBlob();
          const resourceName = key.split("/").pop() ?? key;
          resourceFiles.push(
            new File([resourceBlob], resourceName, {
              type: resourceBlob.type || "application/octet-stream",
            }),
          );
        }

        const { ThreeDFileViewer } = await import(
          "../../../three-d-file-viewer"
        );

        if (ctx.signal.aborted) throw new DOMException("Aborted", "AbortError");

        return {
          Component: ThreeDFileViewer,
          format,
          maxFileBytes:
            fileSizePolicy.resolve({
              fileName: meta.fileName,
              mimeType: meta.mimeType,
              fileType: content.source.fileType?.toLowerCase() ?? "3d",
            }).hardBytes ?? false,
          mainFile,
          resourceFiles,
        };
      },
      resolveToolbarCapabilities: () => ({
        page: false,
        search: false,
        zoom: false,
      }),
    });
  },
);
