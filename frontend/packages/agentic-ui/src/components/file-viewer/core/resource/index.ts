/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { FileMeta, PreviewReadLimits } from "../types";
import type { FileSource } from "../../types";
import { decodeTextBytes } from "../../shared";
import {
  RemoteContent,
  ResourceNetworkError,
  oversizedResource,
} from "./remote-content";

import {
  ResourceReadBudget,
  ResourceReadLimitError,
  validateReadLimits,
} from "./read-budget";
export { ResourceReadLimitError } from "./read-budget";
export { ResourceNetworkError } from "./remote-content";

/** 资源读取链路使用的网络与取消配置。 */
export interface ResourceReadOptions {
  /** 覆盖全局 fetch 的请求实现，便于宿主接入鉴权或测试。 */
  fetcher?: typeof fetch;
  /** source 切换或组件卸载时触发的取消信号。 */
  signal?: AbortSignal;
}

/** 内容式与引用式资源共享的生命周期基类。 */
export abstract class ResolvedSource {
  protected objectURL: string | null = null;
  protected terminationReason: Error | null = null;
  protected readonly readController = new AbortController();
  #onAbort = () => this.dispose();

  protected constructor(
    readonly source: FileSource,
    protected readonly options: ResourceReadOptions = {},
  ) {
    options.signal?.addEventListener("abort", this.#onAbort, { once: true });
  }

  protected assertAvailable() {
    if (this.terminationReason) throw this.terminationReason;
    if (this.options.signal?.aborted) {
      this.dispose();
      throw this.terminationReason;
    }
  }

  protected stop(reason: Error) {
    this.terminationReason ??= reason;
    this.options.signal?.removeEventListener("abort", this.#onAbort);
    this.readController.abort();
    if (this.objectURL && typeof URL !== "undefined") {
      URL.revokeObjectURL(this.objectURL);
    }
    this.objectURL = null;
  }

  /** 返回无需再次读取即可确定或按需解析的文件元信息。 */
  abstract getMeta(): Promise<FileMeta>;

  /** 释放由当前资源实例创建的 object URL 和缓存引用。 */
  dispose() {
    this.stop(new DOMException("Resource has been released.", "AbortError"));
  }
}

const toArrayBuffer = (bytes: ArrayBuffer | Uint8Array) => {
  if (bytes instanceof ArrayBuffer) return bytes.slice(0);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

const getSourceName = (source: FileSource) => {
  if (source.name) return source.name;
  if (source.kind === "file") return source.file.name;
  if (source.kind === "url") {
    try {
      const url = new URL(source.url);
      const segment = url.pathname.split("/").filter(Boolean).at(-1);
      return segment ? decodeURIComponent(segment) : undefined;
    } catch {
      return undefined;
    }
  }
  return source.name;
};

const EXT_MIME: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tiff: "image/tiff",
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  pdf: "application/pdf",
  json: "application/json",
  jsonl: "application/x-ndjson",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  txt: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  md: "text/markdown",
  yaml: "text/yaml",
  yml: "text/yaml",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  glb: "model/gltf-binary",
  obj: "text/plain",
  zip: "application/zip",
};

export const inferMimeType = (name?: string): string | undefined => {
  if (!name) return undefined;
  const ext = name.toLowerCase().split(".").at(-1);
  return ext ? EXT_MIME[ext] : undefined;
};

const getSourceMimeType = (source: FileSource) => {
  if (source.fileType) return source.fileType;
  if (source.kind === "file")
    return source.file.type || inferMimeType(source.file.name);
  return inferMimeType(getSourceName(source));
};

/** 为内容式 Adapter 提供不可变 Blob 缓存，按需展开独立字节。 */
export class ResolvedContent extends ResolvedSource {
  #blobPromise: Promise<Blob> | null = null;
  #objectURLPromise: Promise<string> | null = null;
  #remote: RemoteContent | undefined;
  #budget: ResourceReadBudget | undefined;
  #budgetMaxBytes = Number.POSITIVE_INFINITY;
  #loadedBytes = 0;
  #fileMaxBytes: number | false = false;
  #previewBytes: number | undefined;

  setReadLimit(maxBytes: number | false) {
    this.#fileMaxBytes = maxBytes;
    this.#remote?.setReadLimit(maxBytes);
  }

  setPreviewLimit(maxBytes: number | undefined) {
    this.#previewBytes = maxBytes;
  }

  constructor(source: FileSource, options: ResourceReadOptions = {}) {
    super(source, options);
  }

  bindReadLimits(budget: ResourceReadBudget, maxBytes?: number) {
    this.assertAvailable();
    try {
      this.#budget = budget;
      this.#budgetMaxBytes = maxBytes ?? Number.POSITIVE_INFINITY;
      if (this.source.kind === "url")
        this.getRemote().bindReadLimits(budget, this, this.#budgetMaxBytes);
      else {
        if (this.#loadedBytes > 0) this.validateKnownLength();
        this.charge(this.#loadedBytes);
      }
    } catch (cause) {
      throw this.fail(cause);
    }
  }

  private getRemote() {
    if (this.source.kind !== "url") throw new Error("Not a remote resource.");
    this.#remote ??= new RemoteContent(this.source.url, {
      fetcher: this.options.fetcher,
      signal: this.readController.signal,
    });
    this.#remote.setReadLimit(this.#fileMaxBytes);
    return this.#remote;
  }

  async getMeta(): Promise<FileMeta> {
    this.assertAvailable();
    try {
      this.validateKnownLength();
      const fileSize =
        this.source.kind === "file"
          ? this.source.file.size
          : this.source.kind === "bytes"
            ? this.source.bytes.byteLength
            : await this.getRemote().getSize();
      this.assertAvailable();
      return {
        fileName: getSourceName(this.source),
        fileSize,
        mimeType:
          this.source.kind === "file"
            ? this.source.file.type || undefined
            : getSourceMimeType(this.source),
      };
    } catch (cause) {
      throw this.fail(cause);
    }
  }

  /** 每次展开独立字节，允许解析器修改或转移所有权，不暴露内部缓存。 */
  async getArrayBuffer() {
    const bytes = await (await this.getBlob()).arrayBuffer();
    this.assertAvailable();
    return bytes;
  }

  /** 本地保留 File，远端与 bytes 只缓存一份不可变 Blob。 */
  async getBlob(type?: string) {
    this.assertAvailable();
    if (this.#previewBytes !== undefined)
      return new Blob(
        [toArrayBuffer(await this.getHeadBytes(this.#previewBytes))],
        {
          type: type ?? getSourceMimeType(this.source),
        },
      );
    return this.readBlob(false, type);
  }

  /** 下载读取完整原文，保留独立资源预算，跳过部分预览视图和格式体积策略。 */
  getOriginalBlob() {
    return this.readBlob(true);
  }

  private async readBlob(original: boolean, type?: string) {
    this.assertAvailable();
    const checkFileSize = (size: number | undefined) => {
      if (
        !original &&
        this.#fileMaxBytes !== false &&
        size !== undefined &&
        size > this.#fileMaxBytes
      )
        throw oversizedResource();
    };
    checkFileSize(
      this.source.kind === "file"
        ? this.source.file.size
        : this.source.kind === "bytes"
          ? this.source.bytes.byteLength
          : undefined,
    );
    if (!this.#blobPromise)
      this.#blobPromise = (async () => {
        try {
          this.validateKnownLength();
          if (this.source.kind === "file") {
            this.charge(this.source.file.size);
            return this.source.file;
          }
          let blob: Blob;
          if (this.source.kind === "url")
            blob = await this.getRemote().getBlob(original);
          else {
            this.charge(this.source.bytes.byteLength);
            const sourceBytes = this.source.bytes;
            blob = new Blob([
              sourceBytes instanceof ArrayBuffer
                ? sourceBytes
                : sourceBytes.buffer instanceof ArrayBuffer
                  ? new Uint8Array(
                      sourceBytes.buffer,
                      sourceBytes.byteOffset,
                      sourceBytes.byteLength,
                    )
                  : Uint8Array.from(sourceBytes),
            ]);
          }
          this.assertAvailable();
          return blob.slice(0, blob.size, getSourceMimeType(this.source) ?? "");
        } catch (cause) {
          throw this.fail(cause);
        }
      })();
    const blob = await this.#blobPromise;
    this.assertAvailable();
    checkFileSize(blob.size);
    return type === undefined || type === blob.type
      ? blob
      : blob.slice(0, blob.size, type);
  }

  /** 嗅探与后续正文复用同一个响应；仅复制调用方请求的前缀。 */
  async getHeadBytes(maxBytes: number) {
    this.assertAvailable();
    const size = Math.min(
      this.#previewBytes ?? Infinity,
      Number.isNaN(maxBytes) ? 0 : Math.max(0, Math.trunc(maxBytes)),
    );
    if (size === 0) return new Uint8Array();
    try {
      this.validateKnownLength();
      let head: Uint8Array;
      if (this.source.kind === "url")
        head = await this.getRemote().getHeadBytes(size);
      else if (this.source.kind === "file") {
        const length = Math.min(size, this.source.file.size);
        this.charge(length);
        head = new Uint8Array(
          await this.source.file.slice(0, length).arrayBuffer(),
        );
      } else {
        const length = Math.min(size, this.source.bytes.byteLength);
        this.charge(length);
        head =
          this.source.bytes instanceof ArrayBuffer
            ? new Uint8Array(this.source.bytes.slice(0, length))
            : this.source.bytes.slice(0, length);
      }
      this.assertAvailable();
      return head;
    } catch (cause) {
      throw this.fail(cause);
    }
  }

  async getObjectURL() {
    this.assertAvailable();
    this.#objectURLPromise ??= (async () => {
      const blob = await this.getBlob();
      this.assertAvailable();
      this.objectURL = URL.createObjectURL(blob);
      return this.objectURL;
    })();
    const url = await this.#objectURLPromise;
    this.assertAvailable();
    return url;
  }

  async getText(encoding = "utf-8") {
    return decodeTextBytes(await this.getArrayBuffer(), encoding);
  }

  override dispose() {
    super.dispose();
    this.clearReadState();
  }
  private clearReadState() {
    this.#remote?.dispose();
    this.#remote = undefined;
    this.#blobPromise = null;
    this.#objectURLPromise = null;
  }
  private fail(cause: unknown) {
    const error =
      cause instanceof Error
        ? cause
        : new ResourceNetworkError("Failed to read file.", cause);
    this.stop(error);
    this.clearReadState();
    return this.terminationReason ?? error;
  }
  private validateKnownLength() {
    this.assertAvailable();
    const length =
      this.source.kind === "file"
        ? this.source.file.size
        : this.source.kind === "bytes"
          ? this.source.bytes.byteLength
          : undefined;
    if (length !== undefined && length > this.#budgetMaxBytes)
      throw new ResourceReadLimitError();
  }
  private charge(length: number) {
    if (length > this.#budgetMaxBytes || !Number.isSafeInteger(length))
      throw new ResourceReadLimitError();
    this.#budget?.charge(this, length);
    this.#loadedBytes = Math.max(this.#loadedBytes, length);
  }
}

/** 为引用式 Adapter 提供稳定 URL，避免主动拉取远端内容。 */
export class ResolvedReference extends ResolvedSource {
  constructor(source: FileSource, options: ResourceReadOptions = {}) {
    super(source, options);
  }

  /** 返回不要求下载远端正文即可确定的文件元信息。 */
  async getMeta(): Promise<FileMeta> {
    this.assertAvailable();
    if (this.source.kind === "file") {
      return {
        fileName: getSourceName(this.source),
        fileSize: this.source.file.size,
        mimeType: this.source.file.type || undefined,
      };
    }
    return {
      fileName: getSourceName(this.source),
      mimeType: getSourceMimeType(this.source),
    };
  }

  /** 返回原始 URL，或为本地 File / bytes 创建受生命周期管理的 object URL。 */
  async getReferenceURL() {
    this.assertAvailable();
    if (this.source.kind === "url") return this.source.url;
    if (this.objectURL) return this.objectURL;
    if (this.source.kind === "bytes") {
      const blob = new Blob([toArrayBuffer(this.source.bytes)]);
      this.objectURL ??= URL.createObjectURL(blob);
      return this.objectURL;
    }
    this.objectURL ??= URL.createObjectURL(this.source.file);
    return this.objectURL;
  }
}

/** Core 解析后的主资源与伴随资源集合。 */
export interface ResolvedResources {
  /** 按 Adapter 模式解析的主文件资源。 */
  main: ResolvedContent | ResolvedReference;
  /** 按调用方 key 和文件名索引的内容式伴随资源。 */
  resources: Map<string, ResolvedContent>;
}

export const resolveSource = (
  source: FileSource,
  mode: "content-based" | "reference-based",
  options: ResourceReadOptions = {},
) => {
  return mode === "reference-based"
    ? new ResolvedReference(source, options)
    : new ResolvedContent(source, options);
};

export const resolveCompanionResources = (
  resources: readonly { key: string; source: FileSource }[] = [],
  options: ResourceReadOptions = {},
) => {
  const resolved = new Map<string, ResolvedContent>();
  for (const resource of resources) {
    const content = new ResolvedContent(resource.source, options);
    resolved.set(resource.key, content);
    const name = getSourceName(resource.source);
    if (name && !resolved.has(name)) resolved.set(name, content);
  }
  return resolved;
};

/** 所有别名共享资源身份；未读取的伴随资源不消耗累计源字节预算。 */
export const applyReadLimits = (
  main: ResolvedContent | ResolvedReference,
  resources: ReadonlyMap<string, ResolvedContent>,
  limits: PreviewReadLimits,
) => {
  validateReadLimits(limits);
  const budget = new ResourceReadBudget(limits.maxTotalBytes);
  if (main instanceof ResolvedContent) {
    main.bindReadLimits(budget, limits.maxMainBytes);
  }
  for (const resource of new Set(resources.values())) {
    if (resource !== main) {
      resource.bindReadLimits(budget, limits.maxResourceBytes);
    }
  }
};
