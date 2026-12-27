/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  XLSX_WORKER_PROTOCOL_VERSION,
  type XlsxWorkerMessage,
  type XlsxWorkerRequest,
} from "./types";
import {
  extractSpreadsheetDownloadReason,
  parseXlsxBuffer,
} from "./xlsxParser";

type WorkerScope = {
  onmessage: ((event: MessageEvent<XlsxWorkerRequest>) => void) | null;
  postMessage: (message: XlsxWorkerMessage) => void;
};

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = async ({ data }) => {
  if (
    data?.version !== XLSX_WORKER_PROTOCOL_VERSION ||
    !Number.isSafeInteger(data.taskId) ||
    !(data.buffer instanceof ArrayBuffer)
  ) {
    return;
  }

  try {
    const result = await parseXlsxBuffer(data.buffer);
    scope.postMessage({
      result,
      taskId: data.taskId,
      type: "success",
      version: XLSX_WORKER_PROTOCOL_VERSION,
    });
  } catch (error) {
    scope.postMessage({
      downloadReason: extractSpreadsheetDownloadReason(error),
      message: error instanceof Error ? error.message : String(error),
      taskId: data.taskId,
      type: "error",
      version: XLSX_WORKER_PROTOCOL_VERSION,
    });
  }
};

scope.postMessage({
  type: "ready",
  version: XLSX_WORKER_PROTOCOL_VERSION,
});
