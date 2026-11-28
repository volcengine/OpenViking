// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { safeError as safe } from './logger.mjs';

const DEFAULT_MAX_FRAME_BYTES = 5_000_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const HEADER_END = Buffer.from('\r\n\r\n');

// JSON-RPC 2.0 over a child's stdio: frames in, frames out, and which reply
// answers which request. It knows nothing about any runtime: what a method
// means, what a turn is and when input may be sent all stay with its owner.
//
// `framing` is how one message is delimited on the pipe: 'ndjson' (one JSON
// object per line: ACP, Factory stream-jsonrpc) or 'content-length' (the LSP
// header framing vscode-jsonrpc writes: Copilot's headless server).
// `envelope(frame, kind)` lets a protocol add its own fields to every frame it
// sends; `kind` is 'request', 'response' or 'notification'.
export class JsonRpcStdioPeer {
  constructor({
    label = 'runtime',
    logPrefix = 'runtime',
    logger = null,
    idPrefix = 'rpc',
    framing = 'ndjson',
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    envelope = null,
    onMessage = null,
    onFrame = null,
    onOverflow = null,
  } = {}) {
    if (framing !== 'ndjson' && framing !== 'content-length') {
      throw new TypeError(`unsupported JSON-RPC framing: ${framing}`);
    }
    this.label = label;
    this.logPrefix = logPrefix;
    this.logger = logger;
    this.idPrefix = idPrefix;
    this.framing = framing;
    this.maxFrameBytes = maxFrameBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.envelope = envelope ?? ((frame) => frame);
    // Requests and notifications the child sends; replies never reach it.
    this.onMessage = onMessage;
    // Every parsed frame, before it is routed.
    this.onFrame = onFrame;
    // One inbound frame grew past maxFrameBytes: the owner ends the process.
    this.onOverflow = onOverflow;
    this.pending = new Map();
    this.seq = 0;
    this.text = '';
    this.bytes = Buffer.alloc(0);
    this.stderrText = '';
  }

  // A fresh process starts with empty buffers; pending requests are settled
  // by rejectFor / rejectAll, never dropped here.
  reset() {
    this.text = '';
    this.bytes = Buffer.alloc(0);
    this.stderrText = '';
  }

  _write(child, frame, kind) {
    const body = JSON.stringify(this.envelope({ jsonrpc: '2.0', ...frame }, kind));
    if (this.framing === 'ndjson') {
      child.stdin.write(`${body}\n`);
      return;
    }
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  }

  // The id the next request would get. A caller takes one first when the
  // child names the request by its id later on (Droid's queue notifications).
  nextId() {
    this.seq += 1;
    return `${this.idPrefix}-${this.seq}`;
  }

  // Resolves with the reply's result. A non-finite timeout waits for as long
  // as the child lives (a prompt that answers when its turn ends).
  request(child, method, params, timeoutMs = this.defaultTimeoutMs, id = this.nextId()) {
    if (!child?.stdin?.writable) {
      return Promise.reject(new Error(`${this.label} is disconnected`));
    }
    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${this.label} rpc timed out: ${method}`));
        }, timeoutMs)
        : null;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, child, method });
      try {
        this._write(child, { id, method, ...(params !== undefined ? { params } : {}) }, 'request');
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(child, method, params) {
    try {
      this._write(child, { method, ...(params !== undefined ? { params } : {}) }, 'notification');
    } catch {}
  }

  // Answer a request the child made: `reply` is { result } or { error }.
  respond(child, id, reply) {
    try { this._write(child, { id, ...reply }, 'response'); } catch {}
  }

  rejectFor(child, error) {
    for (const [id, pending] of this.pending) {
      if (pending.child !== child) continue;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      try { pending.reject(error); } catch {}
    }
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      try { pending.reject(error); } catch {}
    }
    this.pending.clear();
  }

  read(chunk, child) {
    if (this.framing === 'ndjson') this._readLines(String(chunk), child);
    else this._readFramed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'), child);
  }

  _overflow(child) {
    this.text = '';
    this.bytes = Buffer.alloc(0);
    this.onOverflow?.(new Error(`${this.label} stdout line exceeded local limit`), child);
  }

  _readLines(chunk, child) {
    if (Buffer.byteLength(this.text, 'utf8') + Buffer.byteLength(chunk, 'utf8') > this.maxFrameBytes) {
      this._overflow(child);
      return;
    }
    this.text += chunk;
    let index;
    while ((index = this.text.indexOf('\n')) >= 0) {
      const line = this.text.slice(0, index);
      this.text = this.text.slice(index + 1);
      if (line.trim()) this._dispatch(line, child);
    }
  }

  _readFramed(chunk, child) {
    this.bytes = this.bytes.length === 0 ? chunk : Buffer.concat([this.bytes, chunk]);
    for (;;) {
      const headerEnd = this.bytes.indexOf(HEADER_END);
      if (headerEnd < 0) {
        if (this.bytes.length > 8_192) this._overflow(child);
        return;
      }
      const match = /content-length:\s*(\d+)/i.exec(this.bytes.subarray(0, headerEnd).toString('latin1'));
      if (!match) {
        // Not a frame header: skip it so one stray banner line cannot stall the stream.
        this.bytes = this.bytes.subarray(headerEnd + HEADER_END.length);
        continue;
      }
      const length = Number(match[1]);
      if (length > this.maxFrameBytes) {
        this._overflow(child);
        return;
      }
      const start = headerEnd + HEADER_END.length;
      if (this.bytes.length < start + length) return;
      const body = this.bytes.subarray(start, start + length).toString('utf8');
      this.bytes = this.bytes.subarray(start + length);
      this._dispatch(body, child);
    }
  }

  _dispatch(text, child) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (!message || typeof message !== 'object') return;
    try {
      this.onFrame?.(message, child);
      if (message.id !== undefined && message.method === undefined) {
        this._settle(message);
        return;
      }
      if (typeof message.method === 'string') this.onMessage?.(message, child);
    } catch (error) {
      this.logger?.warn?.(`${this.logPrefix}_line_error`, { error: safe(error) });
    }
  }

  _settle(message) {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.error) {
      const error = new Error(message.error.message || `${this.label} rpc error`);
      error.code = message.error.code;
      error.data = message.error.data;
      pending.reject(error);
      return;
    }
    pending.resolve(message.result);
  }

  // stderr is diagnostics only: bounded, line by line, at debug level.
  readStderr(chunk) {
    this.stderrText += String(chunk);
    if (this.stderrText.length > this.maxFrameBytes) this.stderrText = this.stderrText.slice(-4_000);
    let index;
    while ((index = this.stderrText.indexOf('\n')) >= 0) {
      const line = this.stderrText.slice(0, index);
      this.stderrText = this.stderrText.slice(index + 1);
      if (line.trim()) this.logger?.debug?.(`${this.logPrefix}_stderr`, { detail: safe(line.slice(0, 500)) });
    }
  }
}
