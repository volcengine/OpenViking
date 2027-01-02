// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, it } from 'node:test';
import { imageSize } from 'image-size';
import { INLINE_IMAGE_LIMITS, inlineImageBlocks } from '../src/inline-images.mjs';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { localSocketPath } from '../src/platform/index.mjs';

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([length, body, crc]);
}

// An RGB PNG of random pixels: it does not compress, so its size is close to
// width * height * 3, like a large screenshot or photo sent from a phone.
function noisePng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const rows = [];
  for (let y = 0; y < height; y += 1) rows.push(Buffer.from([0]), crypto.randomBytes(width * 3));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows), { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function mediaFile(t, name, bytes, mimeType = 'image/png') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-inline-images-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, name);
  fs.writeFileSync(file, bytes);
  return { path: file, name, kind: 'image', mime_type: mimeType, size: bytes.length };
}

describe('inlineImageBlocks', () => {
  it('passes a small image through untouched without loading the resizer', async (t) => {
    const small = noisePng(64, 48);
    let loaded = false;
    const blocks = await inlineImageBlocks(
      [mediaFile(t, 'small.png', small), { path: '/x.pdf', name: 'x.pdf', mime_type: 'application/pdf', size: 3 }],
      { resizer: async () => { loaded = true; return null; } },
    );
    assert.deepEqual(blocks, [{ type: 'image', data: small.toString('base64'), mimeType: 'image/png' }]);
    assert.equal(loaded, false);
  });

  it('shrinks a large image with Pi\'s resizer below the inline limits', async (t) => {
    const large = noisePng(2400, 1000); // ~7.2 MB, wider than the 2000px edge
    const blocks = await inlineImageBlocks([mediaFile(t, 'large.png', large)]);

    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'image');
    assert.ok(blocks[0].data.length <= INLINE_IMAGE_LIMITS.maxBytes, `inline image is ${blocks[0].data.length} base64 bytes`);
    const { width, height } = imageSize(Buffer.from(blocks[0].data, 'base64'));
    assert.ok(width <= INLINE_IMAGE_LIMITS.maxWidth && height <= INLINE_IMAGE_LIMITS.maxHeight, `${width}x${height}`);
    assert.ok(width / height > 2.3 && width / height < 2.5, 'aspect ratio kept');
  });

  it('falls back to the original only while it is modest, and otherwise names the file instead', async (t) => {
    const noResizer = { resizer: async () => null };
    const modest = noisePng(700, 700); // ~1.5 MB: too big to pass as is, small enough to send
    const [kept] = await inlineImageBlocks([mediaFile(t, 'modest.png', modest)], noResizer);
    assert.deepEqual(kept, { type: 'image', data: modest.toString('base64'), mimeType: 'image/png' });

    const huge = mediaFile(t, 'huge.png', noisePng(1500, 1500)); // ~6.75 MB
    const [note] = await inlineImageBlocks([huge], noResizer);
    assert.equal(note.type, 'text');
    assert.ok(note.text.includes(huge.path));
  });

  it('shares two resize slots across overlapping calls and preserves each result order', async (t) => {
    const file = mediaFile(t, 'wide.png', noisePng(2001, 1));
    let active = 0;
    let maxActive = 0;
    const options = { resizer: async () => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { data: 'cmVzaXplZA==', mimeType: 'image/jpeg' };
    } };
    const modest = mediaFile(t, 'small.png', noisePng(2, 1));
    const results = await Promise.all(Array.from({ length: 7 }, () => inlineImageBlocks([file, modest], options)));
    assert.equal(maxActive, 2, 'keep parallel resizing while bounding all overlapping calls');
    for (const blocks of results) {
      assert.deepEqual(blocks, [
        { type: 'image', data: 'cmVzaXplZA==', mimeType: 'image/jpeg' },
        { type: 'image', data: fs.readFileSync(modest.path).toString('base64'), mimeType: 'image/png' },
      ]);
    }
  });

  it('releases slots after loader rejection, resize failure, and missing files', async (t) => {
    const file = mediaFile(t, 'wide.png', noisePng(2001, 1));
    const missing = { ...file, path: path.join(path.dirname(file.path), 'missing.png') };
    const rejected = new Error('loader failed');
    const results = await Promise.allSettled([
      inlineImageBlocks([file], { resizer: async () => { throw rejected; } }),
      inlineImageBlocks([file], { resizer: async () => async () => { throw new Error('decoder failed'); } }),
      inlineImageBlocks([missing]),
      inlineImageBlocks([file], { resizer: async () => null }),
      inlineImageBlocks([file], { resizer: async () => null }),
    ]);
    assert.deepEqual(results[0], { status: 'rejected', reason: rejected });
    const fallback = [{ type: 'image', data: fs.readFileSync(file.path).toString('base64'), mimeType: 'image/png' }];
    assert.deepEqual(results.slice(1), [fallback, [], fallback, fallback].map((value) => ({ status: 'fulfilled', value })));
  });
  it('removes cancelled queued images without reading them or blocking fresh calls', { timeout: 2_000 }, async (t) => {
    const file = mediaFile(t, 'wide.png', noisePng(2001, 1));
    const queued = mediaFile(t, 'queued.png', noisePng(2001, 1));
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    let active = 0;
    const held = { resizer: async () => async () => {
      if (++active === 2) started.resolve();
      await gate.promise;
      return null;
    } };
    const workers = [inlineImageBlocks([file], held), inlineImageBlocks([file], held)];
    t.after(async () => { gate.resolve(); await Promise.allSettled(workers); });
    await started.promise;
    const originalReadSync = fs.readFileSync;
    const originalReadAsync = fs.promises.readFile;
    let queuedReads = 0;
    let freshReads = 0;
    t.mock.method(fs, 'readFileSync', (filename, ...args) => {
      if (filename === queued.path) queuedReads += 1;
      if (filename === file.path) freshReads += 1;
      return originalReadSync(filename, ...args);
    });
    t.mock.method(fs.promises, 'readFile', (filename, ...args) => {
      if (filename === queued.path) queuedReads += 1;
      if (filename === file.path) freshReads += 1;
      return originalReadAsync(filename, ...args);
    });
    const controller = new AbortController();
    const pending = Array.from({ length: 3 }, () => inlineImageBlocks([queued], { signal: controller.signal }));
    const rejected = pending.map((call) => assert.rejects(call, (error) => error === controller.signal.reason));
    controller.abort();
    await Promise.all(rejected); // Must settle while both workers are still held.
    assert.equal(queuedReads, 0);
    const fresh = inlineImageBlocks([file], { resizer: async () => null });
    gate.resolve();
    await fresh;
    await Promise.all(workers);
    assert.ok(freshReads >= 1, 'sanity check: readFile spy must observe active reads');
    assert.equal(queuedReads, 0, 'cancelled queue entries must never read files later');
  });

  it('rejects active cancellation promptly but keeps its slot until resizing settles', { timeout: 2_000 }, async (t) => {
    const file = mediaFile(t, 'wide.png', noisePng(2001, 1));
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const controller = new AbortController();
    let count = 0;
    const options = { signal: controller.signal, resizer: async () => async () => {
      if (++count === 2) started.resolve();
      await gate.promise;
      return null;
    } };
    const calls = [inlineImageBlocks([file, file], options), inlineImageBlocks([file, file], options)];
    const rejected = calls.map((call) => assert.rejects(call, (error) => error === controller.signal.reason));
    t.after(async () => { gate.resolve(); await Promise.allSettled(calls); });
    await started.promise;
    controller.abort();
    await Promise.all(rejected);
    let freshStarted = false;
    const fresh = inlineImageBlocks([file], { resizer: async () => async () => { freshStarted = true; return null; } });
    await new Promise(setImmediate);
    assert.equal(freshStarted, false, 'aborted native workers still own the two slots');
    gate.resolve();
    await fresh;
    assert.equal(count, 2, 'remaining images in the cancelled batches must not start');
  });

  it('skips pre-aborted batches and does not start decoding after cancellation during loading', { timeout: 2_000 }, async (t) => {
    const file = mediaFile(t, 'wide.png', noisePng(2001, 1));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(inlineImageBlocks([file], { signal: controller.signal }), (error) => error === controller.signal.reason);
    const gate = Promise.withResolvers();
    const loading = Promise.withResolvers();
    const active = new AbortController();
    let decoded = false;
    const call = inlineImageBlocks([file], { signal: active.signal, resizer: async () => {
      loading.resolve();
      await gate.promise;
      return async () => { decoded = true; return null; };
    } });
    t.after(() => gate.resolve());
    const rejected = assert.rejects(call, (error) => error === active.signal.reason);
    await loading.promise;
    active.abort();
    await rejected;
    gate.resolve();
    await new Promise(setImmediate);
    assert.equal(decoded, false);
  });

  it('POST /v1/call skips inlineImageBlocks when client disconnects during service.call()', { timeout: 2_000 }, async (t) => {
    const file = mediaFile(t, 'wide.png', noisePng(2001, 1));
    const socketPath = localSocketPath(path.dirname(file.path));
    const started = Promise.withResolvers();
    const finishCall = Promise.withResolvers();
    const server = await startActionApi({
      socketPath,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      service: {
        tools: () => [],
        async call() {
          started.resolve();
          await finishCall.promise;
          return { text: 'downloaded', media: [file] };
        },
      },
    });
    t.after(() => stopActionApi(server));

    const originalReadSync = fs.readFileSync;
    const originalReadAsync = fs.promises.readFile;
    let imageReads = 0;
    t.mock.method(fs, 'readFileSync', (filename, ...args) => {
      if (filename === file.path) imageReads += 1;
      return originalReadSync(filename, ...args);
    });
    t.mock.method(fs.promises, 'readFile', (filename, ...args) => {
      if (filename === file.path) imageReads += 1;
      return originalReadAsync(filename, ...args);
    });

    const payload = JSON.stringify({ tool: 'download', input: {}, inline_images: true });
    const req = http.request({
      socketPath, path: '/v1/call', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    });
    req.on('error', () => {});
    req.end(payload);
    await started.promise;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    finishCall.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(imageReads, 0, 'must not read or resize images after client disconnected during service.call()');
  });
});
