/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export { FileViewer } from "./FileViewer";
export * from "./adapters";
export type { BuiltinFileViewerAnnotation } from "./builtin-annotations";
export type {
  Admission,
  AdapterLoadContext,
  PreviewProgress,
  PreviewReadLimits,
  BaseAnnotation,
  ConfirmSlotProps,
  DOMAnchor,
  ErrorSlotProps,
  FileViewerAnnotation,
  FileViewerError,
  FileViewerSelection,
  FileViewerSlots,
  FileViewerState,
  ImageAnchor,
  ImageRegion,
  LoadingSlotProps,
  PDFAnchor,
  PDFRect,
  PowerPointAnchor,
  PowerPointBounds,
  SelectionToolOptions,
  TextAnchor,
  ViewerHandle,
  ViewerSelectionToolState,
  ViewerState,
  XLSXAnchor,
} from "./core/types";
export type { ResolvedCapabilities } from "./core/capabilities";
export type {
  FileSource,
  FileViewerLocale,
  FileViewerLinkClickHandler,
  FileViewerLinkClickInfo,
  FileViewerProps,
  FileViewerResource,
  FileViewerSourceKind,
  FileViewerSourceMode,
  FileViewerTheme,
} from "./types";
