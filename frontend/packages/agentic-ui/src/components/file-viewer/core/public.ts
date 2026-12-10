/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

export { defineAdapter } from "./defineAdapter";
export { FileViewerCore } from "./shell";
export { SKIP_ASSESS } from "./types";
export type {
  CapabilityConfig,
  DownloadSlotProps,
  DownloadReason,
  ResolvedCapabilities,
} from "./capabilities";
export type { AdapterFileSizeOptions, FileSizeLimits } from "./gate";
export type { ResolvedContent, ResolvedReference } from "./resource";
export type {
  Adapter,
  PreviewProgress,
  PreviewReadLimits,
  AdapterFactory,
  AdapterLoadContext,
  AdapterModule,
  AdapterSetupCtx,
  AdapterViewModeContext,
  Admission,
  AdmissionPartialLimit,
  AssessContext,
  BaseAnnotation,
  BuiltinFileViewerAnnotation,
  ConfirmSlotProps,
  ContentRendererProps,
  ErrorSlotProps,
  FileAdapter,
  FileAdapterMatch,
  FileMeta,
  FileViewerAnnotation,
  FileViewerCoreProps,
  FileViewerError,
  FileViewerFileType,
  FileViewerMode,
  FileViewerSelection,
  FileViewerSlots,
  FileViewerState,
  LoadingSlotProps,
  Logger,
  DOMAnchor,
  ImageAnchor,
  ImageRegion,
  PageFitStrategy,
  PDFAnchor,
  PDFRect,
  PrepareContext,
  PowerPointAnchor,
  PowerPointBounds,
  ReferenceRendererProps,
  RendererBaseProps,
  RendererProps,
  RenderAdmission,
  ResolvedTheme,
  RouteSniffContext,
  SelectionToolOptions,
  ToolbarCapabilityContext,
  TextAnchor,
  ViewerHandle,
  ViewerPageState,
  ViewerSearchState,
  ViewerSelectionToolState,
  ViewerState,
  ViewerViewMode,
  ViewerViewModeOption,
  ViewerZoomState,
  XLSXAnchor,
} from "./types";
export type { EnvCapabilities } from "../shared";
export type {
  FileSource,
  FileViewerLocale,
  FileViewerResource,
  FileViewerSourceKind,
  FileViewerSourceMode,
  FileViewerTheme,
} from "../types";
