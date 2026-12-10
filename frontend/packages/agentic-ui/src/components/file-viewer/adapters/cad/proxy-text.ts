/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CadPoint } from "./types";
export interface ProxyText2 {
  value: string;
  position: CadPoint;
  normal: CadPoint;
  direction: CadPoint;
  height: number;
  widthFactor: number;
  obliqueAngle: number;
  tracking: number;
  backwards: boolean;
  upsideDown: boolean;
  vertical: boolean;
  decorated: boolean;
}
/** Text2 wire fields corroborated against ezdxf's MIT proxygraphic reader and the 23-file corpus.
 * https://github.com/mozman/ezdxf/blob/master/src/ezdxf/proxygraphic.py
 * Strings are NUL terminated and padded to a four-byte boundary; padding is not text.
 */
export function decodeProxyText2(
  data: Uint8Array,
  encoding = "windows-1252",
): ProxyText2 | null {
  if (data.length < 136 || data.length > 128 * 1024) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const point = (offset: number): CadPoint => [
    view.getFloat64(offset, true),
    view.getFloat64(offset + 8, true),
    view.getFloat64(offset + 16, true),
  ];
  let end = 72;
  while (end < data.length && data[end] !== 0 && end - 72 <= 16_384) end++;
  if (end === data.length || end - 72 > 16_384) return null;
  const cursor = (end + 4) & ~3;
  if (cursor + 60 > data.length) return null;
  let value: string;
  try {
    value = new TextDecoder(encoding, { fatal: true }).decode(
      data.subarray(72, end),
    );
  } catch {
    if (data.subarray(72, end).some((byte) => byte >= 128)) return null;
    value = new TextDecoder("ascii").decode(data.subarray(72, end));
  }
  const result: ProxyText2 = {
    value,
    position: point(0),
    normal: point(24),
    direction: point(48),
    height: view.getFloat64(cursor + 8, true),
    widthFactor: view.getFloat64(cursor + 16, true),
    obliqueAngle: view.getFloat64(cursor + 24, true),
    tracking: view.getFloat64(cursor + 32, true),
    backwards: view.getUint32(cursor + 40, true) !== 0,
    upsideDown: view.getUint32(cursor + 44, true) !== 0,
    vertical: view.getUint32(cursor + 48, true) !== 0,
    decorated:
      view.getUint32(cursor + 52, true) !== 0 ||
      view.getUint32(cursor + 56, true) !== 0,
  };
  if (
    ![
      ...result.position,
      ...result.normal,
      ...result.direction,
      result.height,
      result.widthFactor,
      result.obliqueAngle,
      result.tracking,
    ].every(Number.isFinite) ||
    result.height <= 0 ||
    result.widthFactor <= 0 ||
    Math.hypot(...result.direction) < 1e-15 ||
    Math.hypot(...result.normal) < 1e-15
  )
    return null;
  return result;
}
