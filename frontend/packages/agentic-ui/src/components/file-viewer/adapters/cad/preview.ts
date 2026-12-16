/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CadThumbnail } from "./types";

const MAX_PREVIEW_BYTES = 1024 * 1024;
const MAX_PREVIEW_PIXELS = 1024 * 1024;
const SENTINEL = [
  0x1f, 0x25, 0x6d, 0x07, 0xd4, 0x36, 0x28, 0x28, 0x9d, 0x57, 0xca, 0x3f, 0x9d,
  0x44, 0x10, 0x2b,
];
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];
const validDimensions = (width: number, height: number) =>
  Number.isSafeInteger(width) &&
  Number.isSafeInteger(height) &&
  width > 0 &&
  height > 0 &&
  width <= 2048 &&
  height <= 2048 &&
  width * height <= MAX_PREVIEW_PIXELS;

/** Inspect only the fixed header and bounded preview directory, never the section/decompression tables. */
export function extractSavedPreview(
  bytes: ArrayBuffer,
): { format: "dib" | "png"; bytes: Uint8Array } | null {
  if (bytes.byteLength < 32) return null;
  const data = new Uint8Array(bytes);
  const version = new TextDecoder().decode(data.subarray(0, 6));
  if (!/^AC10(14|15|18|21|24|27)$/.test(version)) return null;
  const view = new DataView(bytes);
  const offset = view.getUint32(13, true);
  if (offset < 32 || offset + 21 > bytes.byteLength) return null;
  if (!SENTINEL.every((value, index) => data[offset + index] === value))
    return null;
  const size = view.getUint32(offset + 16, true);
  const count = data[offset + 20];
  if (
    count === 0 ||
    count > 32 ||
    size > MAX_PREVIEW_BYTES ||
    offset + 21 + count * 9 > bytes.byteLength
  )
    return null;
  for (let index = 0; index < count; index++) {
    const cursor = offset + 21 + index * 9;
    const code = data[cursor];
    if (code !== 2 && code !== 6) continue;
    const start = view.getUint32(cursor + 1, true);
    const length = view.getUint32(cursor + 5, true);
    if (
      length === 0 ||
      length > MAX_PREVIEW_BYTES ||
      start < offset + 21 + count * 9 ||
      start + length > bytes.byteLength ||
      start + length > offset + MAX_PREVIEW_BYTES
    )
      continue;
    return {
      format: code === 2 ? "dib" : "png",
      bytes: data.slice(start, start + length),
    };
  }
  return null;
}

/** Decode exactly uncompressed 8-bit BITMAPINFOHEADER DIB, including bottom-up rows and padding. */
export function decodeDib8(bytes: Uint8Array): CadThumbnail | null {
  if (bytes.byteLength < 40 || bytes.byteLength > MAX_PREVIEW_BYTES)
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(0, true) !== 40 ||
    view.getUint16(12, true) !== 1 ||
    view.getUint16(14, true) !== 8 ||
    view.getUint32(16, true) !== 0
  )
    return null;
  const width = view.getInt32(4, true);
  const signedHeight = view.getInt32(8, true);
  const height = Math.abs(signedHeight);
  if (!validDimensions(width, height)) return null;
  const colors = view.getUint32(32, true) || 256;
  if (colors > 256) return null;
  const start = 40 + colors * 4;
  const stride = (width + 3) & ~3;
  if (start + stride * height > bytes.byteLength) return null;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sourceY = signedHeight < 0 ? y : height - y - 1;
    for (let x = 0; x < width; x++) {
      const paletteIndex = bytes[start + sourceY * stride + x];
      if (paletteIndex >= colors) return null;
      const palette = 40 + paletteIndex * 4;
      const target = (y * width + x) * 4;
      pixels[target] = bytes[palette + 2];
      pixels[target + 1] = bytes[palette + 1];
      pixels[target + 2] = bytes[palette];
      pixels[target + 3] = 255;
    }
  }
  return { kind: "rgba", pixels, width, height };
}

export async function readSavedThumbnail(
  bytes: ArrayBuffer,
): Promise<CadThumbnail | null> {
  const preview = extractSavedPreview(bytes);
  if (!preview) return null;
  if (preview.format === "dib") return decodeDib8(preview.bytes);
  const data = preview.bytes;
  if (data.length < 33 || !PNG.every((value, index) => data[index] === value))
    return null;
  const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452)
    return null;
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (
    !validDimensions(width, height) ||
    typeof createImageBitmap !== "function" ||
    typeof OffscreenCanvas === "undefined"
  )
    return null;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(
      new Blob([new Uint8Array(data)], { type: "image/png" }),
    );
    if (bitmap.width !== width || bitmap.height !== height) return null;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    return {
      kind: "rgba",
      width,
      height,
      pixels: new Uint8Array(ctx.getImageData(0, 0, width, height).data),
    };
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}
