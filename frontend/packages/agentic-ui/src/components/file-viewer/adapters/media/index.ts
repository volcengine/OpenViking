/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { defineAdapter } from "../../core/defineAdapter";
import type { SelectionToolOptions } from "../../core/types";
import type {
  MediaAdapterOptions,
  MediaSelectionPayload,
  MediaTimeRange,
} from "./types";

export type { MediaAdapterOptions, MediaSelectionPayload, MediaTimeRange };

const resolveSelectionToolOptions = (
  option?: boolean | SelectionToolOptions,
): Required<SelectionToolOptions> => {
  if (typeof option === "boolean") {
    return { defaultActive: false, enabled: option };
  }
  if (!option) return { defaultActive: false, enabled: false };
  return {
    defaultActive: option.defaultActive ?? false,
    enabled: option.enabled === true,
  };
};

/** 创建音视频引用式 Adapter；播放器运行时在实际挂载或播放意图后加载。 */
export const media = defineAdapter<MediaAdapterOptions>((options = {}) => {
  return ({ emitSelection, locale }) => {
    const selectionTool = resolveSelectionToolOptions(options.selectionTool);
    const selectionEnabled = selectionTool.enabled && !!emitSelection;
    return {
      load: async () => {
        const { createMediaViewerComponent } = await import("./MediaViewer");
        return {
          Component: createMediaViewerComponent(
            {
              selectionTool: {
                ...selectionTool,
                enabled: selectionEnabled,
                label: locale === "zh-CN" ? "片段选择" : "Range select",
              },
            },
            selectionEnabled ? emitSelection : undefined,
          ),
        };
      },
      match: {
        extensions: ["mp4", "mp3", "wav"],
        fileTypes: ["video", "audio"],
        mimeTypes: [
          "video/mp4",
          "audio/mpeg",
          "audio/mp3",
          "audio/wav",
          "audio/x-wav",
        ],
      },
      mode: "reference-based",
      name: "media",
      resolveToolbarCapabilities: ({ fileType }) => ({
        fullscreen: fileType !== "video",
        page: false,
        search: false,
        zoom: false,
      }),
    };
  };
});
