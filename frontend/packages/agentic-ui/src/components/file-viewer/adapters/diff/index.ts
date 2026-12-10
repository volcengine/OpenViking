/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { defineAdapter } from "../../core/defineAdapter";
import { createFileSizePolicy, MIB } from "../../core/gate";
import type { ResolvedContent } from "../../core/resource";
import { createDiffT } from "./messages";
import type { DiffAdapterOptions } from "./types";

export type {
  DiffAdapterOptions,
  DiffAnchor,
  DiffAnnotation,
  DiffEntryRef,
  DiffSelectionPayload,
  DiffTextRange,
  DiffViewMode,
} from "./types";

const sniffPatch = (head: Uint8Array) => {
  const encoding =
    head[0] === 0xff && head[1] === 0xfe
      ? "utf-16le"
      : head[0] === 0xfe && head[1] === 0xff
        ? "utf-16be"
        : "utf-8";
  const text = new TextDecoder(encoding).decode(head.subarray(0, 4096));
  return (
    /^(?:diff --(?:git|cc|combined) )/m.test(text) ||
    /^--- .+\r?\n\+\+\+ .+\r?\n@@ /m.test(text) ||
    (/^From [\da-f]{40,64} Mon Sep 17 00:00:00 2001\r?$/im.test(text) &&
      /^Subject:.*\[PATCH/im.test(text))
  );
};

/** 预览一份 Diff/Patch 文件；完整版本比较、补丁应用和写回由宿主负责。 */
export const diff = defineAdapter<DiffAdapterOptions>((options = {}) => {
  const fileSizePolicy = createFileSizePolicy(
    ["diff", "patch"] as const,
    { softBytes: 2 * MIB, hardBytes: 16 * MIB },
    options.fileSize,
    undefined,
    { "text/x-diff": "diff", "text/x-patch": "patch" },
  );
  const normalized: DiffAdapterOptions = {
    defaultViewMode: options.defaultViewMode ?? "unified",
    intraline: options.intraline ?? "word",
  };
  return ({ emitSelection, locale }) => {
    const t = createDiffT(locale);
    return {
      name: "diff",
      mode: "content-based",
      match: {
        extensions: ["diff", "patch"],
        fileTypes: ["diff"],
        mimeTypes: ["text/x-diff", "text/x-patch"],
        sniff: sniffPatch,
      },
      assess: fileSizePolicy.assess,
      load: async ({ signal }) => {
        const { createDiffViewerComponent } = await import("./DiffViewer");
        signal.throwIfAborted();
        return {
          Component: createDiffViewerComponent(normalized, emitSelection),
        };
      },
      prepare: async (source, context) => {
        const { prepareDiff } = await import("./prepare");
        context.signal.throwIfAborted();
        return prepareDiff(source as ResolvedContent, context, normalized);
      },
      disposePrepared: (prepared) => {
        if (
          prepared &&
          typeof prepared === "object" &&
          "presentations" in prepared &&
          prepared.presentations instanceof Map
        )
          prepared.presentations.clear();
      },
      getDefaultViewMode: () => normalized.defaultViewMode!,
      supportedViewModes: [
        { value: "unified", label: t("unified") },
        { value: "split", label: t("split") },
      ],
      resolveToolbarCapabilities: () => ({ page: false, zoom: false }),
      validate: () => {
        if (!["unified", "split"].includes(normalized.defaultViewMode!))
          throw new TypeError("Invalid diff view mode");
        if (!["word", "character", false].includes(normalized.intraline!))
          throw new TypeError("Invalid intraline mode");
      },
    };
  };
});
