/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { defineAdapter } from "../../core/defineAdapter";
import { createFileSizePolicy, MIB } from "../../core/gate";
import type {
  FileViewerAnnotation,
  ImageAnchor,
  SelectionToolOptions,
} from "../../core/types";
import { parseImageDimensions, sniffBitmap } from "./dimensions";
import type { ImageAdapterOptions, ImageSelectionPayload } from "./types";

/** 图片 Adapter 的矩形与多边形 mask 注解类型。 */
export type ImageAnnotation = FileViewerAnnotation<"image", ImageAnchor>;
export type { ImageAdapterOptions, ImageSelectionPayload };

export const IMAGE_EXTENSIONS = [
  "png",
  "apng",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "avif",
  "svg",
] as const;

const resolveSelectionToolOptions = (
  option?: boolean | SelectionToolOptions,
): Required<SelectionToolOptions> => {
  if (typeof option === "boolean") {
    return { defaultActive: false, enabled: option };
  }
  if (!option) {
    return { defaultActive: false, enabled: false };
  }
  return {
    defaultActive: option.defaultActive ?? false,
    enabled: option.enabled === true,
  };
};

/** 创建图片 Adapter；危险 SVG 会先净化，交互预览运行时仅在命中后加载。 */
export const image = defineAdapter<ImageAdapterOptions>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    IMAGE_EXTENSIONS,
    {
      softBytes: 50 * MIB,
      hardBytes: 100 * MIB,
      byExtension: { svg: { softBytes: 2 * MIB, hardBytes: 8 * MIB } },
    },
    options.fileSize,
    undefined,
    {
      "image/png": "png",
      "image/apng": "apng",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "image/gif": "gif",
      "image/avif": "avif",
      "image/svg+xml": "svg",
    },
  );
  return ({ emitSelection, locale }) => {
    const selectionTool = resolveSelectionToolOptions(options.selectionTool);
    const selectionEnabled = selectionTool.enabled && !!emitSelection;
    return {
      assess: async (content, ctx) => {
        const sizeAdmission = await fileSizePolicy.assess(content, ctx);
        if (sizeAdmission.mode === "download") return sizeAdmission;
        if (ctx.fileName?.toLowerCase().endsWith(".svg")) {
          return sizeAdmission;
        }
        const dimensions = parseImageDimensions(
          await content.getHeadBytes(256 * 1024),
        );
        if (!dimensions) return sizeAdmission;
        const pixels = dimensions.width * dimensions.height;
        const softPixels = 40_000_000;
        const hardPixels = Math.max(softPixels, 100_000_000);
        if (pixels > hardPixels) {
          return { mode: "download", reason: "oversized" };
        }
        if (pixels > softPixels) {
          return { mode: "confirm", reason: "oversized" };
        }
        return sizeAdmission;
      },
      load: async () => {
        const { createImageViewerComponent } = await import("./ImageViewer");
        return {
          Component: createImageViewerComponent(
            {
              selectionTool: {
                ...selectionTool,
                enabled: selectionEnabled,
                label: locale === "zh-CN" ? "区域选择" : "Region select",
              },
            },
            selectionEnabled ? emitSelection : undefined,
          ),
        };
      },
      match: {
        extensions: IMAGE_EXTENSIONS,
        fileTypes: ["image"],
        mimeTypes: [
          "image/png",
          "image/jpeg",
          "image/webp",
          "image/gif",
          "image/avif",
          "image/svg+xml",
        ],
        sniff: sniffBitmap,
      },
      mode: "content-based",
      name: "image",
      resolveToolbarCapabilities: () => ({
        page: false,
        search: false,
        zoom: false,
      }),
    };
  };
});
