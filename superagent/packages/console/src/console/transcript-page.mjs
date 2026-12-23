// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { formatTranscript, transcriptLine } from '../../../daemon/src/worker-transcript.mjs';

// These are bounds on one drawer request, independent of the small excerpt
// carried across Worker handovers. Count calls before grouping them for display.
const PAGE_ENTRIES = 200;
const PAGE_BYTES = 16 * 1024 * 1024;
const BLOCK_BYTES = 64 * 1024;

class SessionCursorError extends Error {
  status = 409;
  code = 'session_changed';
}

// Split on LF bytes before decoding UTF-8. A page stops at a complete line,
// even when a block boundary falls inside a multibyte character.
function* backwards(fd, end) {
  const floor = Math.max(0, end - PAGE_BYTES);
  const parts = [];
  let offset = end;
  while (offset > floor) {
    const size = Math.min(offset - floor, BLOCK_BYTES);
    const block = Buffer.allocUnsafe(size);
    offset -= size;
    if (fs.readSync(fd, block, 0, size, offset) !== size) throw new SessionCursorError();
    let right = size;
    while (right > 0) {
      const lf = block.lastIndexOf(10, right - 1);
      parts.push(block.subarray(lf + 1, right));
      if (lf < 0) break;
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts.reverse());
      yield { end, next: offset + lf, line };
      parts.length = 0;
      end = offset + lf;
      right = lf;
    }
  }
  if (end > 0) yield { end, next: floor, line: floor ? null : Buffer.concat(parts.reverse()) };
}

function readPage(fd, file, runtime, before) {
  const { dev, ino, size, birthtimeMs } = fs.fstatSync(fd);
  // Keep the offset stable across appends, but reject a cursor from another
  // session, rotated file or runtime. No client-provided path is ever opened.
  const key = createHash('sha256').update(JSON.stringify([runtime, file, dev, ino, birthtimeMs])).digest('hex').slice(0, 16);
  let end = size, skip = 0;
  if (before != null) {
    const match = /^([a-f0-9]{16}):([1-9]\d{0,15}):(-1|0|[1-9]\d{0,7})$/.exec(before);
    if (!match || match[1] !== key || Number(match[2]) > size) throw new SessionCursorError();
    end = Number(match[2]);
    skip = Number(match[3]);
  }
  const newest = [];
  let oversized = false;
  for (const row of backwards(fd, end)) {
    if (!row.line) {
      // Retry an ordinary boundary line whole on the next page. If a single
      // line exceeds a page, signal the gap and advance to its preceding LF.
      if (row.end - row.next === PAGE_BYTES || skip === -1) {
        oversized = true;
        skip = -1;
        end = row.next;
      }
      break;
    }
    const batch = skip === -1 ? [] : transcriptLine(runtime, row.line.toString('utf8'));
    // A single Pi response or TraeX append can straddle the page.
    if (skip > batch.length) throw new SessionCursorError();
    for (let i = batch.length - 1 - Math.max(0, skip); i >= 0 && newest.length < PAGE_ENTRIES; i--) {
      newest.push({ entry: batch[i], end, skip });
      skip++;
    }
    if (skip < batch.length && skip !== -1) break;
    skip = 0;
    end = row.next;
    if (newest.length === PAGE_ENTRIES) break;
  }
  // The remote console also limits a JSON response to 16 MiB. A tool name
  // can appear in the summary, counts and full call. Re-page from the first
  // deferred item if this expansion would exceed the response limit.
  while (true) {
    const entries = formatTranscript([newest.map(r => r.entry).reverse()], {
      entries: PAGE_ENTRIES, entryChars: Infinity, inputChars: Infinity, chars: Infinity,
      structured: true, toolLimit: Infinity, toolArgChars: Infinity,
    });
    const page = { entries, nextBefore: end ? [key, end, skip].join(':') : null, oversized };
    if (Buffer.byteLength(JSON.stringify({ runtime, state: 'ok', ...page })) <= PAGE_BYTES) return page;
    if (newest.length === 1) return { ...page, entries: [], oversized: true };
    [{ end, skip }] = newest.splice(Math.floor(newest.length / 2));
  }
}

export function transcriptPage(file, runtime, before) {
  const fd = fs.openSync(file, 'r');
  try { return readPage(fd, file, runtime, before); }
  finally { fs.closeSync(fd); }
}
