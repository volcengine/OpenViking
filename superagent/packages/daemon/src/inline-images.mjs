// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { imageSize } from 'image-size';

// Images a tool hands back (get_message_media) travel inline to the model as
// base64. The connector keeps the original on disk and the tool's text names
// its path; only the inline copy is reduced here, so a vision model gets a
// readable picture without a multi-megabyte payload per image in its context,
// its provider request, and every runtime event that echoes the result.
export const MAX_INLINE_IMAGE_FILE_BYTES = 10_000_000;
export const INLINE_IMAGE_LIMITS = Object.freeze({ maxWidth: 2000, maxHeight: 2000, maxBytes: 1_000_000 });
// When the image cannot be reduced (no decoder for it, say), the original
// still goes inline up to the size providers commonly accept per image.
export const INLINE_IMAGE_FALLBACK_BYTES = 4_500_000;

function base64Bytes(bytes) {
  return Math.ceil(bytes / 3) * 4;
}

function fitsAsIs(bytes) {
  if (base64Bytes(bytes.length) > INLINE_IMAGE_LIMITS.maxBytes) return false;
  let dimensions;
  try { dimensions = imageSize(bytes); } catch { return true; }
  return !(dimensions.width > INLINE_IMAGE_LIMITS.maxWidth || dimensions.height > INLINE_IMAGE_LIMITS.maxHeight);
}

let defaultResizer = null;
// Pi's Photon (WASM) resizer, already a daemon dependency: no native build.
// Loaded on the first image that needs it, so tool calls without one stay
// cheap.
function loadResizer() {
  defaultResizer ??= import('@earendil-works/pi-coding-agent').then(
    (module) => (typeof module.resizeImage === 'function' ? module.resizeImage : null),
    () => null,
  );
  return defaultResizer;
}

// A resize creates a Photon WASM worker, whose decoded pixels can far exceed
// the compressed file size. Share two slots across tool calls in this process;
// separate MCP adapters have independent budgets. Acquire a slot before reading
// the file so queued requests retain only media metadata.
const INLINE_IMAGE_CONCURRENCY = 2;
let activeImages = 0;
const waitingImages = [];

function withImageSlot(task, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      const index = waitingImages.indexOf(run);
      if (index !== -1) waitingImages.splice(index, 1);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    const run = () => {
      activeImages += 1;
      const work = (async () => {
        try {
          signal?.throwIfAborted();
          return await task();
        } finally {
          signal?.removeEventListener('abort', abort);
          activeImages -= 1;
          waitingImages.shift()?.();
        }
      })();
      // Cancellation settles the caller immediately. Keep the slot until an
      // already-started Photon worker settles; it has no cancellation API.
      work.then(resolve, reject);
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (activeImages < INLINE_IMAGE_CONCURRENCY) run();
    else waitingImages.push(run);
  });
}

async function inlineImage(item, resizer, signal) {
  const mimeType = String(item?.mime_type ?? '');
  if (!mimeType.startsWith('image/')) return [];
  if (!Number.isFinite(item.size) || item.size > MAX_INLINE_IMAGE_FILE_BYTES) return [];
  return withImageSlot(async () => {
    let bytes;
    try { bytes = await fs.promises.readFile(item.path, { signal }); } catch (error) {
      if (signal?.aborted) throw error;
      return [];
    }
    if (fitsAsIs(bytes)) return [{ type: 'image', data: bytes.toString('base64'), mimeType }];

    const resizeImage = await resizer();
    signal?.throwIfAborted();
    if (typeof resizeImage === 'function') {
      let resized;
      try { resized = await resizeImage(new Uint8Array(bytes), mimeType, { ...INLINE_IMAGE_LIMITS }); } catch {}
      signal?.throwIfAborted();
      if (resized?.data && resized.mimeType) return [{ type: 'image', data: resized.data, mimeType: resized.mimeType }];
    }
    if (base64Bytes(bytes.length) <= INLINE_IMAGE_FALLBACK_BYTES) {
      return [{ type: 'image', data: bytes.toString('base64'), mimeType }];
    }
    const name = String(item.name || 'image');
    return [{ type: 'text', text: `[${name} is not shown inline: it could not be reduced to a size the model accepts. The original is at ${item.path}.]` }];
  }, signal);
}

// Content blocks for the images among a tool's media, in order. A `resizer`
// returning Pi's resizeImage signature can be injected for tests.
export async function inlineImageBlocks(media = [], { resizer = loadResizer, signal } = {}) {
  signal?.throwIfAborted();
  const blocks = [];
  for (const item of Array.isArray(media) ? media : []) {
    signal?.throwIfAborted();
    blocks.push(...await inlineImage(item, resizer, signal));
  }
  signal?.throwIfAborted();
  return blocks;
}
