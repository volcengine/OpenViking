/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { PreparedTable } from "../../core/types";
import { TABLE_RUNTIME_LIMITS } from "./runtime-limits";
import {
  XLSX_WORKER_PROTOCOL_VERSION,
  type XlsxWorkerMessage,
  type XlsxWorkerRequest,
} from "./types";
import type { SpreadsheetDownloadReason } from "./xlsxPreflight";

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0] as const;
const XLSX_WORKER_BOOT_TIMEOUT_MS = 10_000;

let nextTaskId = 0;

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[]) =>
  bytes.byteLength >= prefix.length &&
  prefix.every((value, index) => bytes[index] === value);

const createDownloadError = (
  message: string,
  downloadReason: SpreadsheetDownloadReason,
) => Object.assign(new Error(message), { downloadReason });

const createAbortError = () => new DOMException("Aborted", "AbortError");

export interface ParseXlsxInWorkerOptions {
  bootTimeoutMs?: number;
  createWorker?: () => Worker;
  timeoutMs?: number;
}

const defaultCreateWorker = () =>
  new Worker(new URL("./xlsx.worker.js", import.meta.url), {
    name: "file-viewer-xlsx",
    type: "module",
  });

/**
 * 在可被 `terminate()` 终止的 Web Worker 中执行 XLSX 解包与解析，
 * 避免恶意或畸形表格在浏览器主线程同步阻塞或耗尽内存。
 */
export const parseXlsxInWorker = async (
  buffer: ArrayBuffer,
  signal: AbortSignal,
  options: ParseXlsxInWorkerOptions = {},
): Promise<PreparedTable> => {
  if (signal.aborted) {
    throw createAbortError();
  }

  const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  if (hasPrefix(head, OLE2_MAGIC)) {
    throw createDownloadError("Encrypted spreadsheet", "encrypted-spreadsheet");
  }
  if (!hasPrefix(head, ZIP_MAGIC)) {
    throw createDownloadError(
      "Not a ZIP-based XLSX",
      "corrupt-or-unsupported-spreadsheet",
    );
  }

  const createWorker = options.createWorker ?? defaultCreateWorker;
  if (!options.createWorker && typeof Worker === "undefined") {
    throw createDownloadError(
      "Web Worker is unavailable for XLSX parsing",
      "corrupt-or-unsupported-spreadsheet",
    );
  }

  const taskId = ++nextTaskId;
  const bootTimeoutMs = options.bootTimeoutMs ?? XLSX_WORKER_BOOT_TIMEOUT_MS;
  const timeoutMs = options.timeoutMs ?? TABLE_RUNTIME_LIMITS.workerTimeoutMs;

  return new Promise<PreparedTable>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = createWorker();
    } catch {
      reject(
        createDownloadError(
          "Failed to start XLSX parser Worker",
          "corrupt-or-unsupported-spreadsheet",
        ),
      );
      return;
    }

    let settled = false;
    let ready = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result?: PreparedTable, error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener("abort", handleAbort);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      if (error !== undefined) {
        reject(error);
      } else if (result !== undefined) {
        resolve(result);
      }
    };

    const handleAbort = () => finish(undefined, createAbortError());

    timer = setTimeout(() => {
      finish(
        undefined,
        createDownloadError(
          "XLSX parser Worker boot timed out",
          "spreadsheet-security-limit",
        ),
      );
    }, bootTimeoutMs);

    signal.addEventListener("abort", handleAbort, { once: true });

    worker.onerror = () => {
      finish(
        undefined,
        createDownloadError(
          "XLSX parser Worker exited unexpectedly",
          "corrupt-or-unsupported-spreadsheet",
        ),
      );
    };

    worker.onmessageerror = () => {
      finish(
        undefined,
        createDownloadError(
          "Cannot deserialize XLSX parser Worker response",
          "corrupt-or-unsupported-spreadsheet",
        ),
      );
    };

    worker.onmessage = ({ data }: MessageEvent<XlsxWorkerMessage>) => {
      if (
        settled ||
        signal.aborted ||
        data?.version !== XLSX_WORKER_PROTOCOL_VERSION
      ) {
        return;
      }

      if (data.type === "ready") {
        if (ready) return;
        ready = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {
          finish(
            undefined,
            createDownloadError(
              "XLSX parsing timed out",
              "spreadsheet-security-limit",
            ),
          );
        }, timeoutMs);

        try {
          // 复制一份 buffer 以便零拷贝 transfer，避免 detach 宿主缓存的 ArrayBuffer。
          const payloadBuffer = buffer.slice(0);
          const request: XlsxWorkerRequest = {
            buffer: payloadBuffer,
            taskId,
            version: XLSX_WORKER_PROTOCOL_VERSION,
          };
          worker.postMessage(request, [payloadBuffer]);
        } catch (error) {
          finish(
            undefined,
            createDownloadError(
              error instanceof Error ? error.message : String(error),
              "corrupt-or-unsupported-spreadsheet",
            ),
          );
        }
        return;
      }

      if (data.taskId !== taskId) {
        return;
      }

      if (data.type === "success") {
        finish(data.result);
      } else if (data.type === "error") {
        finish(undefined, createDownloadError(data.message, data.downloadReason));
      }
    };
  });
};
