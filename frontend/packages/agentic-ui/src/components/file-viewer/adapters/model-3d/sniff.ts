/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Prepared3DModel } from "../../core/types";

const GLB_MAGIC = 0x46546c67;
const FBX_BINARY_MAGIC = [
  0x4b, 0x61, 0x79, 0x64, 0x61, 0x72, 0x61, 0x20, 0x46, 0x42, 0x58, 0x20, 0x42,
  0x69, 0x6e, 0x61, 0x72, 0x79, 0x20, 0x20, 0x00,
];
const OBJ_KEYWORD_RE = /^\s*(v|vn|vt|f|o|g|mtllib|usemtl)\s/m;

const textDecoder = new TextDecoder("utf-8", { fatal: false });
const utf16LeDecoder = new TextDecoder("utf-16le", { fatal: false });
const utf16BeDecoder = new TextDecoder("utf-16be", { fatal: false });

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[]) =>
  prefix.every((value, index) => bytes[index] === value);

const isGlb = (head: Uint8Array) => {
  if (head.length < 8) return false;
  const magic =
    (head[0] | (head[1] << 8) | (head[2] << 16) | (head[3] << 24)) >>> 0;
  if (magic !== GLB_MAGIC) return false;
  const version =
    (head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24)) >>> 0;
  return version === 2;
};

const isFbxBinary = (head: Uint8Array) =>
  head.length >= 21 && hasPrefix(head, FBX_BINARY_MAGIC);

const isFbxText = (text: string) =>
  text.includes("FBXHeaderExtension") || /^;\s*FBX/m.test(text);

const isGltfJson = (text: string) => {
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (!trimmed.startsWith("{")) return false;
  return /"asset"\s*:/.test(trimmed) && /"version"\s*:/.test(trimmed);
};

const isObj = (text: string) => OBJ_KEYWORD_RE.test(text);

const decodeStepHead = (head: Uint8Array): string => {
  const slice = head.subarray(0, 4096);
  if (slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe) {
    return utf16LeDecoder.decode(slice.subarray(2));
  }
  if (slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) {
    return utf16BeDecoder.decode(slice.subarray(2));
  }
  return textDecoder.decode(slice).replace(/^\uFEFF/, "");
};

/** 校验 STEP Part 21 头部，支持 UTF-8/UTF-16 BOM 与前导块注释（线性扫描，避免正则回溯）。 */
export const isStepHeader = (head: Uint8Array): boolean => {
  const text = decodeStepHead(head);
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (
      ch === 0x20 ||
      ch === 0x09 ||
      ch === 0x0a ||
      ch === 0x0d ||
      ch === 0x0c ||
      ch === 0xfeff
    ) {
      i += 1;
      continue;
    }
    if (ch === 0x2f /* / */ && i + 1 < n && text.charCodeAt(i + 1) === 0x2a /* * */) {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    break;
  }
  return /^ISO-10303-21\s*;/i.test(text.slice(i));
};

/** 从文件头与文件名识别受支持的 3D 子格式。 */
export const sniff3D = (
  head: Uint8Array,
  ctx: { fileName?: string; extension?: string },
): Prepared3DModel["format"] | null => {
  if (isGlb(head)) return "glb";
  if (isFbxBinary(head)) return "fbx";
  if (isStepHeader(head)) return "step";
  const text = textDecoder.decode(head.slice(0, 4096));
  if (isFbxText(text)) return "fbx";
  if (isGltfJson(text)) return "gltf";
  if (isObj(text)) return "obj";
  const ext = ctx.fileName?.split(".").pop()?.toLowerCase();
  if (ext === "glb") return "glb";
  if (ext === "fbx") return "fbx";
  if (ext === "gltf") return "gltf";
  if (ext === "obj") return "obj";
  if (ext === "step" || ext === "stp") return "step";
  return null;
};
