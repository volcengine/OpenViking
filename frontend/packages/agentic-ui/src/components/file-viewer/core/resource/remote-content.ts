/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { ResourceReadOptions } from "./index";
import { ResourceReadBudget, ResourceReadLimitError } from "./read-budget";

const PREFIX_READ_AHEAD_BYTES = 1024 * 1024;

export const oversizedResource = () =>
  Object.assign(new Error("File exceeds the configured preview size limit."), {
    downloadReason: "oversized" as const,
  });

/** 远端资源因 HTTP、CORS 或网络问题无法读取。 */
export class ResourceNetworkError extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ResourceNetworkError";
    this.cause = cause;
  }
}

/** 同一个 GET 按需消费文件头和正文，过读的 chunk 留给后续读取。 */
export class RemoteContent {
  #response?: Promise<Response>;
  #reader?: ReadableStreamDefaultReader<Uint8Array>;
  #lock: Promise<unknown> = Promise.resolve();
  #chunks: Uint8Array<ArrayBuffer>[] = [];
  #size = 0;
  #complete = false;
  #blob?: Blob;
  #error?: Error;
  #budget?: ResourceReadBudget;
  #owner: object = this;
  #budgetMaxBytes = Number.POSITIVE_INFINITY;
  #declaredBytes?: number;
  #fileMaxBytes: number | false = false;

  setReadLimit(maxBytes: number | false) {
    this.#fileMaxBytes = maxBytes;
  }

  private checkFileSize(size: number, original: boolean) {
    if (!original && this.#fileMaxBytes !== false && size > this.#fileMaxBytes)
      throw oversizedResource();
  }

  constructor(
    private url: string,
    private options: ResourceReadOptions,
  ) {}

  private assertAvailable() {
    if (this.#error) throw this.#error;
    if (this.options.signal?.aborted)
      throw new DOMException("Resource released.", "AbortError");
  }

  bindReadLimits(budget: ResourceReadBudget, owner: object, maxBytes: number) {
    this.assertAvailable();
    try {
      this.#budget = budget;
      this.#owner = owner;
      this.#budgetMaxBytes = maxBytes;
      this.validateDeclaredSize();
      this.charge(this.#size);
    } catch (cause) {
      throw this.fail(cause);
    }
  }

  private validateDeclaredSize() {
    if (this.#declaredBytes !== undefined) {
      if (this.#declaredBytes > this.#budgetMaxBytes)
        throw new ResourceReadLimitError();
      this.#budget?.assertCanRead(this.#owner, this.#declaredBytes);
    }
  }

  private charge(size: number) {
    if (!Number.isSafeInteger(size) || size > this.#budgetMaxBytes)
      throw new ResourceReadLimitError();
    this.#budget?.charge(this.#owner, size);
  }

  private open() {
    this.assertAvailable();
    this.#response ??= (async () => {
      try {
        const response = await (this.options.fetcher ?? fetch)(this.url, {
          signal: this.options.signal,
        });
        if (this.options.signal?.aborted || this.#error) {
          void response.body?.cancel().catch(() => {});
          this.assertAvailable();
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new ResourceNetworkError(
            `Failed to fetch file: ${response.status}`,
          );
        }
        const length = response.headers.get("content-length");
        const encoding = response.headers.get("content-encoding");
        if (
          (!encoding || encoding === "identity") &&
          length !== null &&
          /^\d+$/.test(length)
        ) {
          const size = Number(length);
          if (Number.isSafeInteger(size)) this.#declaredBytes = size;
        }
        try {
          this.validateDeclaredSize();
        } catch (cause) {
          void response.body?.cancel().catch(() => {});
          throw cause;
        }
        return response;
      } catch (cause) {
        throw this.fail(cause);
      }
    })();
    return this.#response;
  }

  async getSize() {
    const response = await this.open();
    if (this.#complete) return this.#size;
    const encoding = response.headers.get("content-encoding");
    const length = response.headers.get("content-length");
    // Content-Length 可能是压缩后的长度；准入最终仍以解码后的实际字节数复核。
    if (
      (!encoding || encoding === "identity") &&
      length !== null &&
      /^\d+$/.test(length)
    ) {
      const size = Number(length);
      if (Number.isSafeInteger(size)) return size;
    }
    return this.#budget ? (await this.getBlob()).size : undefined;
  }

  private serialize<T>(read: () => Promise<T>) {
    const pending = this.#lock.then(read);
    this.#lock = pending.catch(() => {});
    return pending;
  }

  private async readUntil(size: number, original = false) {
    this.assertAvailable();
    if (this.#complete || this.#size >= size) return;
    try {
      const response = await this.open();
      this.assertAvailable();
      if (!response.body?.getReader) {
        if (
          this.#declaredBytes !== 0 &&
          response.status !== 204 &&
          response.status !== 205
        ) {
          if (size !== Infinity || this.#budget)
            throw new ResourceReadLimitError("stream-unavailable");
          const bytes = await response.arrayBuffer();
          this.assertAvailable();
          this.checkFileSize(bytes.byteLength, original);
          this.charge(bytes.byteLength);
          this.#size = bytes.byteLength;
          this.#chunks = [new Uint8Array(bytes)];
        }
        this.#complete = true;
        return;
      }
      const reader = (this.#reader ??= response.body.getReader());
      // 允许最多 1 MiB 的末块余量；路由小前缀保留原缓存上限，文件硬上限仍逐块检查。
      const prefixLimit = Math.max(
        PREFIX_READ_AHEAD_BYTES,
        size + Math.min(size, PREFIX_READ_AHEAD_BYTES),
      );
      while (!this.#complete && this.#size < size) {
        const { value, done } = await reader.read();
        this.assertAvailable();
        if (done) {
          this.#complete = true;
          reader.releaseLock();
          this.#reader = undefined;
        } else if (value.byteLength) {
          const nextSize = this.#size + value.byteLength;
          if (size !== Infinity && !this.#budget && nextSize > prefixLimit)
            throw new ResourceReadLimitError();
          this.checkFileSize(nextSize, original);
          this.charge(nextSize);
          // fetch 的块属于当前资源；只保留视图，不再复制整份文件。
          this.#chunks.push(
            value.buffer instanceof ArrayBuffer
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : Uint8Array.from(value),
          );
          this.#size += value.byteLength;
        }
      }
    } catch (cause) {
      throw this.fail(cause);
    }
  }

  getHeadBytes(size: number) {
    return this.serialize(async () => {
      await this.readUntil(size);
      this.assertAvailable();
      if (this.#blob)
        return new Uint8Array(await this.#blob.slice(0, size).arrayBuffer());
      const head = new Uint8Array(Math.min(size, this.#size));
      let offset = 0;
      for (const chunk of this.#chunks) {
        const count = Math.min(chunk.length, head.length - offset);
        head.set(chunk.subarray(0, count), offset);
        offset += count;
        if (offset === head.length) break;
      }
      return head;
    });
  }

  getBlob(original = false) {
    return this.serialize(async () => {
      this.checkFileSize(this.#size, original);
      await this.readUntil(Infinity, original);
      this.checkFileSize(this.#size, original);
      this.assertAvailable();
      if (!this.#blob) {
        this.#blob = new Blob(this.#chunks);
        this.#chunks = [];
      }
      return this.#blob;
    });
  }

  private fail(cause: unknown) {
    const error =
      cause instanceof Error && "downloadReason" in cause
        ? cause
        : cause instanceof DOMException && cause.name === "AbortError"
          ? cause
          : cause instanceof ResourceNetworkError ||
              cause instanceof ResourceReadLimitError
            ? cause
            : new ResourceNetworkError("Failed to fetch file.", cause);
    this.#error ??= error;
    this.cancel(error);
    return error;
  }

  private cancel(reason: unknown) {
    const reader = this.#reader;
    this.#reader = undefined;
    if (reader)
      void reader
        .cancel(reason)
        .catch(() => {})
        .finally(() => reader.releaseLock());
    // open() may still be pending or the response may not have a reader yet.
    if (this.#response)
      void this.#response
        .then((response) => {
          if (!response.body?.locked) return response.body?.cancel(reason);
        })
        .catch(() => {});
    this.#chunks = [];
    this.#blob = undefined;
  }

  dispose() {
    this.#error ??= new DOMException("Resource released.", "AbortError");
    this.cancel(this.#error);
  }
}
