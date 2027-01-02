// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const RESIZE_SUBPROCESS_TIMEOUT_MS = 30_000;
const MAX_RESIZE_STDOUT_BYTES = 8_000_000;
const SELF_PATH = path.resolve(fileURLToPath(import.meta.url));

function base64Bytes(bytes) {
  return Math.ceil(bytes / 3) * 4;
}

function fitsAsIs(bytes) {
  if (base64Bytes(bytes.length) > INLINE_IMAGE_LIMITS.maxBytes) return false;
  let dimensions;
  try { dimensions = imageSize(bytes); } catch { return true; }
  return !(dimensions.width > INLINE_IMAGE_LIMITS.maxWidth || dimensions.height > INLINE_IMAGE_LIMITS.maxHeight);
}

// Run Pi's Photon (WASM) resizer inside an ephemeral child process so decoded
// pixel memory is always reclaimed by the OS on exit, an extreme-image OOM
// never takes down the daemon or shared DSH host, and AbortSignal kills it
// immediately.
function resizeInSubprocess(bytes, mimeType, limits, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const child = spawn(process.execPath, [SELF_PATH, '--resize', mimeType, JSON.stringify(limits)], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let settled = false;
    let stdoutBytes = 0;
    const chunks = [];
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const killChild = () => { try { child.kill('SIGKILL'); } catch {} };
    const onAbort = () => { killChild(); finish(reject, signal.reason); };
    const timer = setTimeout(() => { killChild(); finish(resolve, null); }, RESIZE_SUBPROCESS_TIMEOUT_MS);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_RESIZE_STDOUT_BYTES) { killChild(); finish(resolve, null); return; }
      chunks.push(chunk);
    });
    child.once('error', () => finish(resolve, null));
    child.once('close', (code) => {
      if (code !== 0) { finish(resolve, null); return; }
      try { finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(resolve, null); }
    });
    child.stdin.end(bytes);
  });
}

async function loadResizer() {
  return resizeInSubprocess;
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
      try { resized = await resizeImage(new Uint8Array(bytes), mimeType, { ...INLINE_IMAGE_LIMITS }, signal); } catch (error) {
        if (signal?.aborted) throw error;
      }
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

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH && process.argv[2] === '--resize') {
  const mimeType = process.argv[3] || '';
  const limits = JSON.parse(process.argv[4] || '{}');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const mod = await import('@earendil-works/pi-coding-agent').catch(() => null);
  const resizeImage = typeof mod?.resizeImage === 'function' ? mod.resizeImage : null;
  const resized = resizeImage ? await resizeImage(new Uint8Array(Buffer.concat(chunks)), mimeType, limits).catch(() => null) : null;
  process.stdout.write(JSON.stringify(resized?.data && resized?.mimeType ? { data: resized.data, mimeType: resized.mimeType } : null));
}
