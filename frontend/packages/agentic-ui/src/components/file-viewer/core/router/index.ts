/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  ErasedFileAdapter,
  FileAdapter,
  FileViewerFileType,
  RouteSniffContext,
} from "../types";
import type { ResolvedContent } from "../resource";
import type { FileSource } from "../../types";
import {
  type DiagnosticContext,
  validateAdapterList,
  warnUnmatchedExplicitFileType,
} from "./diagnostics";

export interface AdapterRegistry {
  /** 按调用方传入顺序保存的全部 Adapter。 */
  adapters: readonly ErasedFileAdapter[];
  /** 按归一化扩展名索引的 Adapter。 */
  byExtension: ReadonlyMap<string, ErasedFileAdapter>;
  /** 按归一化 fileType 索引的 Adapter。 */
  byFileType: ReadonlyMap<FileViewerFileType, ErasedFileAdapter>;
  /** 按归一化 MIME 索引的 Adapter。 */
  byMimeType: ReadonlyMap<string, ErasedFileAdapter>;
  /** 按注册顺序保存的 sniff Adapter。 */
  sniffers: readonly ErasedFileAdapter[];
  /** 由声明 `fileTypes: ["text"]` 的 Adapter 提供的文本兜底。 */
  textFallback?: ErasedFileAdapter;
}

export interface RouteInput extends DiagnosticContext {
  content?: ResolvedContent;
  registry: AdapterRegistry;
  source: FileSource;
}

export interface RouteResult {
  adapter: ErasedFileAdapter;
  reason: "extension" | "fallback-text" | "fileType" | "mimeType" | "sniff";
}

const normalizeExtension = (extension?: string) => {
  return extension?.trim().replace(/^\./, "").toLowerCase();
};

const normalizeMimeType = (mimeType?: string) => {
  return mimeType?.split(";")[0]?.trim().toLowerCase();
};

const getSourceName = (source: FileSource) => {
  if (source.name) return source.name;
  if (source.kind === "file") return source.file.name;
  if (source.kind === "bytes") return source.name;
  try {
    const url = new URL(source.url);
    const segment = url.pathname.split("/").filter(Boolean).at(-1);
    return segment ? decodeURIComponent(segment) : undefined;
  } catch {
    return undefined;
  }
};

const getSourceExtension = (source: FileSource) => {
  const name = getSourceName(source);
  const segment = name?.split(".").at(-1);
  return segment && segment !== name ? normalizeExtension(segment) : undefined;
};

const getSourceMimeType = (source: FileSource) => {
  if (source.kind === "file") return normalizeMimeType(source.file.type);
  return undefined;
};

const normalizeFileType = (fileType?: string) => {
  const value = fileType?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "model-3d") return "3d";
  if (value === "docx") return "word";
  if (value === "pptx") return "powerpoint";
  if (value === "xlsx" || value === "csv" || value === "tsv") return "table";
  return value;
};

const setUnique = <K>(
  map: Map<K, ErasedFileAdapter>,
  key: K,
  adapter: ErasedFileAdapter,
  dimension: keyof Pick<
    FileAdapter["match"],
    "extensions" | "fileTypes" | "mimeTypes"
  >,
) => {
  const current = map.get(key);
  if (current && current !== adapter) {
    throw new Error(
      `[FileViewer] Adapter match.${dimension} conflict for "${String(key)}" between "${current.name}" and "${adapter.name}".`,
    );
  }
  map.set(key, adapter);
};

export const buildRegistry = (
  adapters: readonly ErasedFileAdapter[],
  diagnostics: DiagnosticContext = {},
): AdapterRegistry => {
  const validatedAdapters = validateAdapterList(adapters, diagnostics);
  const byExtension = new Map<string, ErasedFileAdapter>();
  const byFileType = new Map<FileViewerFileType, ErasedFileAdapter>();
  const byMimeType = new Map<string, ErasedFileAdapter>();
  const sniffers: ErasedFileAdapter[] = [];
  let textFallback: ErasedFileAdapter | undefined;
  for (const adapter of validatedAdapters) {
    for (const fileType of adapter.match.fileTypes ?? []) {
      const normalized = normalizeFileType(fileType)!;
      setUnique(byFileType, normalized, adapter, "fileTypes");
      if (normalized === "text") textFallback = adapter;
    }
    for (const extension of adapter.match.extensions ?? []) {
      setUnique(
        byExtension,
        normalizeExtension(extension) ?? extension,
        adapter,
        "extensions",
      );
    }
    for (const mimeType of adapter.match.mimeTypes ?? []) {
      setUnique(
        byMimeType,
        normalizeMimeType(mimeType) ?? mimeType,
        adapter,
        "mimeTypes",
      );
    }
    if (adapter.match.sniff) sniffers.push(adapter);
  }
  return {
    adapters: validatedAdapters,
    byExtension,
    byFileType,
    byMimeType,
    sniffers,
    textFallback,
  };
};

export const getRouteSniffContext = (source: FileSource): RouteSniffContext => {
  return {
    extension: getSourceExtension(source),
    explicitFileType: normalizeFileType(source.fileType),
    fileName: getSourceName(source),
    mimeType: getSourceMimeType(source),
  };
};

export const routeFile = async ({
  content,
  environment,
  registry,
  source,
  warn,
}: RouteInput): Promise<RouteResult | null> => {
  const context = getRouteSniffContext(source);
  if (context.explicitFileType) {
    const adapter = registry.byFileType.get(context.explicitFileType);
    if (adapter) return { adapter, reason: "fileType" };
    warnUnmatchedExplicitFileType(
      context.explicitFileType,
      registry.byFileType.keys(),
      { environment, warn },
    );
  }
  if (context.mimeType) {
    const adapter = registry.byMimeType.get(context.mimeType);
    if (adapter) return { adapter, reason: "mimeType" };
  }
  if (context.extension) {
    const adapter = registry.byExtension.get(context.extension);
    if (adapter) return { adapter, reason: "extension" };
  }
  let head: Uint8Array | undefined;
  if (content && source.mode !== "reference" && registry.sniffers.length > 0) {
    head = await content.getHeadBytes(512);
    for (const adapter of registry.sniffers) {
      if (adapter.match.sniff?.(head, context)) {
        return { adapter, reason: "sniff" };
      }
    }
  }
  if (!content || source.mode === "reference") return null;
  head ??= await content.getHeadBytes(512);
  if (looksBinary(head)) return null;
  if (registry.textFallback) {
    return { adapter: registry.textFallback, reason: "fallback-text" };
  }
  return null;
};

/** Detect binary content by checking for null bytes or high-ratio non-text bytes. */
const looksBinary = (bytes: Uint8Array): boolean => {
  if (bytes.length === 0) return false;
  let suspicious = 0;
  const size = Math.min(bytes.length, 8192);
  for (let i = 0; i < size; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32)) suspicious++;
  }
  return suspicious / size > 0.05;
};
