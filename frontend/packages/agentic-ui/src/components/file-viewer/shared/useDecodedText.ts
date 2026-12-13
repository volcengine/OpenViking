/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useEffect, useState } from "react";

import type { ResolvedContent } from "../core/resource";
import type { RenderAdmission } from "../core/types";
import { detectTextEncoding, decodeTextBytes } from "./encoding";

const normalizeText = (value: string) => value.replace(/\r\n?/g, "\n");

export const sanitizeDecodedText = (value: string) => {
  return normalizeText(value)
    .replaceAll(String.fromCharCode(0), "\uFFFD")
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, "");
};

export const readDecodedText = async (
  content: ResolvedContent,
  admission?: RenderAdmission,
) => {
  const partial = admission?.mode === "partial";
  const byteLimit = partial ? admission.limit.bytes : undefined;
  const bytes =
    byteLimit === undefined
      ? await content.getArrayBuffer()
      : await content.getHeadBytes(byteLimit);
  const fullSize = partial ? (await content.getMeta()).fileSize : undefined;
  const truncated =
    partial &&
    byteLimit !== undefined &&
    bytes.byteLength >= byteLimit &&
    (fullSize === undefined || fullSize > bytes.byteLength);
  let text = sanitizeDecodedText(
    decodeTextBytes(bytes, detectTextEncoding(bytes), truncated),
  );
  if (partial) {
    // 先移除字节截断的尾记录，再应用记录/行数上限，保留最后一条完整记录。
    if (admission.limit.records !== undefined && truncated) {
      text = text.slice(0, Math.max(0, text.lastIndexOf("\n")));
    }
    const limit = admission.limit.lines ?? admission.limit.records;
    if (limit !== undefined) text = text.split("\n", limit).join("\n");
  }
  return text;
};

export const useDecodedText = (
  content: ResolvedContent,
  admission?: RenderAdmission,
) => {
  const [decoded, setDecoded] = useState<{
    content: ResolvedContent;
    error?: unknown;
    text: string;
  }>();

  useEffect(() => {
    let active = true;
    void readDecodedText(content, admission)
      .then((value) => {
        if (active) setDecoded({ content, text: value });
      })
      .catch((cause: unknown) => {
        if (!active) return;
        if (cause instanceof DOMException && cause.name === "AbortError")
          return;
        setDecoded({ content, error: cause, text: "" });
      });
    return () => {
      active = false;
    };
  }, [content, admission]);

  // source 切换后的首帧不能复用上一份文本；空文件也有明确的已完成状态。
  const current = decoded?.content === content ? decoded : undefined;
  return {
    error: current?.error,
    loading: !current,
    text: current?.text ?? "",
  };
};
