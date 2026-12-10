/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { analyse } from "chardet";

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;
const UTF16LE_BOM = [0xff, 0xfe] as const;
const UTF16BE_BOM = [0xfe, 0xff] as const;
const MAX_SAMPLE_BYTES = 256 * 1024;

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[]) => {
  return prefix.every((value, index) => bytes[index] === value);
};

const normalizeEncoding = (encoding?: string): string => {
  const value = encoding?.toLowerCase().replace(/[_\s]/g, "-");
  if (!value) return "utf-8";
  if (value.includes("utf-16le")) return "utf-16le";
  if (value.includes("utf-16be")) return "utf-16be";
  if (value.includes("gb18030") || value.includes("gbk")) return "gb18030";
  if (value.includes("big5")) return "big5";
  if (value.includes("shift") || value.includes("sjis")) return "shift_jis";
  if (value.includes("windows-1252") || value.includes("iso-8859-1")) {
    return "windows-1252";
  }
  if (value.includes("utf-8") || value.includes("ascii")) return "utf-8";
  return "utf-8";
};

export const detectTextEncoding = (input: ArrayBuffer | Uint8Array) => {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (hasPrefix(bytes, UTF8_BOM)) return "utf-8";
  if (hasPrefix(bytes, UTF16LE_BOM)) return "utf-16le";
  if (hasPrefix(bytes, UTF16BE_BOM)) return "utf-16be";
  const sample = bytes.slice(0, MAX_SAMPLE_BYTES);
  const result = analyse(sample)[0]?.name;
  return normalizeEncoding(result);
};

export const decodeTextBytes = (
  input: ArrayBuffer | Uint8Array,
  encoding = "utf-8",
  partial = false,
) => {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return new TextDecoder(normalizeEncoding(encoding), { fatal: false }).decode(
    bytes,
    { stream: partial },
  );
};
