/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  PdfErrorCode,
  TaskAbortedError,
  TaskRejectedError,
  type PdfErrorReason,
} from "@embedpdf/models";

import type { DownloadReason } from "../../core/capabilities";

const CONTENT_ERROR_REASONS = new Map<PdfErrorCode, DownloadReason>([
  [PdfErrorCode.Password, "encrypted-pdf"],
  [PdfErrorCode.Security, "permission-denied"],
  [PdfErrorCode.WrongFormat, "corrupt-or-unsupported-pdf"],
  [PdfErrorCode.NotSupport, "corrupt-or-unsupported-pdf"],
  [PdfErrorCode.LoadDoc, "corrupt-or-unsupported-pdf"],
  [PdfErrorCode.XFALoad, "corrupt-or-unsupported-pdf"],
  [PdfErrorCode.XFALayout, "corrupt-or-unsupported-pdf"],
]);

export const getPdfErrorReason = (
  error: unknown,
): PdfErrorReason | undefined => {
  if (error instanceof TaskRejectedError || error instanceof TaskAbortedError) {
    return error.reason as PdfErrorReason;
  }
  if (
    error &&
    typeof error === "object" &&
    "reason" in error &&
    typeof error.reason === "object" &&
    error.reason !== null &&
    "code" in error.reason
  ) {
    return error.reason as PdfErrorReason;
  }
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "number"
  ) {
    return error as PdfErrorReason;
  }
  return undefined;
};

export const classifyPdfError = (
  error: unknown,
):
  | { kind: "cancelled" }
  | { kind: "download"; reason: DownloadReason }
  | { kind: "page" }
  | { error: unknown; kind: "runtime" } => {
  const reason = getPdfErrorReason(error);
  if (!reason) return { error, kind: "runtime" };
  if (reason.code === PdfErrorCode.Cancelled) return { kind: "cancelled" };
  if (reason.code === PdfErrorCode.PageError) return { kind: "page" };
  const downloadReason = CONTENT_ERROR_REASONS.get(reason.code);
  if (downloadReason) {
    return { kind: "download", reason: downloadReason };
  }
  return { error, kind: "runtime" };
};
