/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { CadReadBudgetError, NotificationType } from "@node-projects/acad-ts";
import type { NotificationEventArgs } from "@node-projects/acad-ts";

/** An explicit reader diagnostic can reject the document without hiding a programming exception. */
export class CadReaderContentError extends Error {
  constructor() {
    super("图纸包含读取错误或缺失的实体定义。");
    this.name = "CadReaderContentError";
  }
}

export function isKnownCadContentError(error: unknown): error is Error {
  if (
    !(error instanceof Error) ||
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof SyntaxError
  )
    return false;
  if (error instanceof CadReaderContentError) return true;
  if (
    [
      "CadNotSupportedException",
      "NotSupportedException",
      "InvalidOperationException",
    ].includes(error.name)
  )
    return true;
  if (
    [
      "LZ77AC18: invalid literal range",
      "LZ77AC18: invalid back reference",
      "LZ77AC18: read past end of source",
      "LZ77AC18: invalid source offset",
    ].includes(error.message)
  )
    return true;
  // Deliberately narrow: an arbitrary RangeError (including stack overflow) is an implementation error.
  return /^(?:Invalid operation for value type\b|\[HandleReference\] invalid reference code\b|Offset is outside the bounds of the DataView\b|Unexpected end of (?:file|data|stream)\b)/i.test(
    error.message,
  );
}

export function handleCadReaderNotification(
  event: NotificationEventArgs,
): void {
  if (event.exception instanceof CadReadBudgetError) throw event.exception;
  if (event.exception) {
    if (isKnownCadContentError(event.exception))
      throw new CadReaderContentError();
    throw event.exception;
  }
  if (
    event.notificationType === NotificationType.Error ||
    /class.*not found|class.*not.*implemented/i.test(event.message)
  )
    throw new CadReaderContentError();
}

export function describeCadFallback(
  message: string,
  hasThumbnail: boolean,
): string {
  const base = message
    .replace(/[，,]?(?:已切换|显示)(?:文件)?保存时缩略图[。.]?/g, "")
    .replace(/[，,。.\s]+$/, "");
  return `${base}，${hasThumbnail ? "显示文件保存时缩略图。" : "请下载原文件查看。"}`;
}
