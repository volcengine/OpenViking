/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { DownloadReason, ResolvedCapabilities } from "../capabilities";
import type { ResolvedContent } from "../resource";
import type {
  FileAdapter,
  FileViewerCoreProps,
  FileViewerError,
  FileViewerFileType,
  AdapterViewModeContext,
  ViewerHandle,
  ViewerViewMode,
  ViewerViewModeOption,
  ViewerState,
} from "../types";

export const createLogger = (name: string) => ({
  debug: () => undefined,
  error: (...args: unknown[]) => console.error(name, ...args),
  warn: (...args: unknown[]) => console.warn(name, ...args),
});

export const toFileViewerError = (
  code: FileViewerError["code"],
  cause: unknown,
): FileViewerError => ({
  cause,
  code,
  message: cause instanceof Error ? cause.message : String(cause),
});

export const isSupportedFileSource = (
  source: unknown,
): source is FileViewerCoreProps["source"] => {
  if (!source || typeof source !== "object") return false;
  const candidate = source as { kind?: unknown };
  if (candidate.kind === "url") {
    return typeof (source as { url?: unknown }).url === "string";
  }
  if (candidate.kind === "file") {
    return (
      typeof File !== "undefined" &&
      (source as { file?: unknown }).file instanceof File
    );
  }
  if (candidate.kind === "bytes") {
    const bytes = (source as { bytes?: unknown }).bytes;
    return bytes instanceof ArrayBuffer || bytes instanceof Uint8Array;
  }
  return false;
};

export const getFileName = (source: FileViewerCoreProps["source"]) => {
  if (!isSupportedFileSource(source)) return undefined;
  if (source.name) return source.name;
  if (source.kind === "file") return source.file.name;
  if (source.kind === "bytes") return source.name;
  try {
    const url = new URL(source.url);
    return decodeURIComponent(
      url.pathname.split("/").filter(Boolean).at(-1) ?? "",
    );
  } catch {
    return undefined;
  }
};

export const getAdapterFileType = (
  adapter: FileAdapter,
  source?: FileViewerCoreProps["source"],
): FileViewerFileType => {
  const explicit =
    source && isSupportedFileSource(source)
      ? source.fileType?.trim().toLowerCase()
      : undefined;
  const aliases: Record<string, FileViewerFileType> = {
    docx: "word",
    "model-3d": "3d",
    pptx: "powerpoint",
  };
  const normalized = explicit ? (aliases[explicit] ?? explicit) : undefined;
  if (normalized && adapter.match.fileTypes?.includes(normalized)) {
    return normalized;
  }
  return adapter.match.fileTypes?.[0] ?? "text";
};

export const getDefaultViewMode = (
  adapter: FileAdapter,
  context: AdapterViewModeContext,
): ViewerViewMode | undefined => {
  const modes = adapter.supportedViewModes;
  if (!modes || modes.length === 0) return undefined;
  return adapter.getDefaultViewMode?.(context) ?? modes[0]?.value;
};

export const isAbort = (error: unknown) => {
  return error instanceof DOMException && error.name === "AbortError";
};

export const disposeResources = (resources?: Map<string, ResolvedContent>) => {
  new Set(resources?.values()).forEach((resource) => resource.dispose());
};

export interface RuntimeCapabilities extends ResolvedCapabilities {
  selectionTool: boolean;
  viewMode: boolean;
}

export const mergeRuntimeCapabilities = (
  base: ResolvedCapabilities,
  handle: ViewerHandle | null,
  supportedViewModes?: readonly ViewerViewModeOption[],
): RuntimeCapabilities => ({
  ...base,
  page: base.page && !!handle?.page,
  search: base.search && !!handle?.search,
  selectionTool: !!handle?.selectionTool,
  viewMode: (supportedViewModes?.length ?? 0) >= 2,
  zoom: base.zoom && !!handle?.zoom,
});

export const getDownloadReason = (cause: unknown) => {
  if (!cause || typeof cause !== "object") return undefined;
  return (cause as { downloadReason?: DownloadReason }).downloadReason;
};

export const getDownloadDescription = (cause: unknown) => {
  if (!cause || typeof cause !== "object") return undefined;
  const value = (cause as { downloadDescription?: unknown })
    .downloadDescription;
  return typeof value === "string" ? value.slice(0, 1000) : undefined;
};

export const getEffectiveViewModes = (
  adapter: FileAdapter,
  state: ViewerState,
) => {
  const declared = adapter.supportedViewModes;
  if (!declared || !state.availableViewModes) return declared;
  const modes = declared.filter((mode) =>
    state.availableViewModes?.includes(mode.value),
  );
  return modes.length ? modes : declared;
};

export const getEffectiveViewMode = (
  adapter: FileAdapter,
  context: AdapterViewModeContext,
  state: ViewerState,
) => {
  const modes = getEffectiveViewModes(adapter, state);
  if (!modes?.length) return undefined;
  const requested = state.viewMode ?? getDefaultViewMode(adapter, context);
  return modes.some((mode) => mode.value === requested && !mode.disabled)
    ? requested
    : modes.find((mode) => !mode.disabled)?.value;
};
