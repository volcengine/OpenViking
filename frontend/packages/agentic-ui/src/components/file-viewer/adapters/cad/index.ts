/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { defineAdapter } from "../../core/defineAdapter";
import { createFileSizePolicy, MIB } from "../../core/gate";
import { CAD_HARD_LIMITS } from "./limits";
import { cadMessages } from "./messages";
import type { CadAdapterOptions, PreparedCadDocument } from "./types";
export type {
  CadAdapterOptions,
  CadDiagnostic,
  CadDiagnostics,
} from "./types";

/** Independent DWG preview; the synchronous factory does not load the CAD parser or Three.js. */
export const cad = defineAdapter<CadAdapterOptions, PreparedCadDocument>(
  (options = {}) => {
    const fileSizePolicy = createFileSizePolicy(
      ["dwg"] as const,
      { softBytes: 40 * MIB, hardBytes: 80 * MIB },
      options.fileSize,
      undefined,
      undefined,
      () => "dwg",
    );
    if (
      options.defaultViewMode &&
      options.defaultViewMode !== "2d" &&
      options.defaultViewMode !== "3d"
    )
      throw new Error("cad.defaultViewMode must be 2d or 3d");
    return ({ locale }) => {
      const messages = cadMessages(locale);
      return {
        name: "cad",
        mode: "content-based",
        match: {
          extensions: ["dwg"],
          fileTypes: ["cad", "dwg"],
          mimeTypes: [
            "application/acad",
            "application/x-acad",
            "application/dwg",
            "image/vnd.dwg",
          ],
          sniff: (head) =>
            head.length >= 6 &&
            /^AC10\d\d$/.test(new TextDecoder().decode(head.subarray(0, 6))),
        },
        assess: fileSizePolicy.assess,
        load: async (context) => {
          context.reportProgress?.({
            phase: "cad-runtime",
            label: messages.runtime,
            estimated: true,
          });
          const { CadViewer } = await import("./CadViewer");
          return { Component: CadViewer };
        },
        prepare: async (source, context) => {
          const content =
            source as import("../../core/resource").ResolvedContent;
          const meta = await content.getMeta();
          const maxFileBytes =
            fileSizePolicy.resolve({
              fileName: meta.fileName,
              mimeType: meta.mimeType,
              fileType: content.source.fileType?.toLowerCase() ?? "cad",
            }).hardBytes ?? false;
          const { prepareCad } = await import("./controller");
          return prepareCad(
            content,
            context,
            CAD_HARD_LIMITS,
            maxFileBytes,
            options,
            locale,
          );
        },
        disposePrepared: async (prepared) => {
          const { releaseCadPrepared } = await import("./controller");
          releaseCadPrepared(prepared);
        },
        supportedViewModes: [
          { label: messages.twoD, value: "2d" },
          { label: messages.threeD, value: "3d" },
        ],
        getDefaultViewMode: () => options.defaultViewMode ?? "2d",
        resolveToolbarCapabilities: () => ({
          page: false,
          search: false,
          selectionTool: false,
          zoom: true,
        }),
      };
    };
  },
);
