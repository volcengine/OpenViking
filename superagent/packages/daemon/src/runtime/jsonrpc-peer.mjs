// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { safeError as safe } from '../logger.mjs';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_MAX_FRAME_BYTES = 5_000_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const HEADER_END = Buffer.from('\r\n\r\n');
// A Content-Length header block is a few dozen bytes; this much without its
// blank line is not one.
const MAX_HEADER_BYTES = 8_192;

// JSON-RPC 2.0 with one CLI process over its stdio: frames in, frames out, and
// which reply answers which request. It knows nothing about any runtime: what
// a method means, what a turn is and when input may be sent all stay with the
// driver that owns it. One peer serves one process: its driver makes it when
// the process is attached and closes it when the process is gone, so a reply
// can never be matched to a request made to another process.
//
// `write(text, timeoutMs)` puts one encoded frame on the process's stdin and
// throws when it cannot; `timeoutMs` is the deadline the caller asked for, so a
// transport that reissues the frame (a shared client) can keep it.
// `trace(dir, frame)` is told of every frame sent ('out', once written) and
// received ('in', before it is parsed) as its JSON text, without the framing. Both come from the `io` the engine gives a driver's `attach`,
// which the driver passes on whole (`...io`), so no driver can leave a frame
// out of the trace (engine.mjs, OV_SUPERAGENT_RUNTIME_TRACE). `framing` is how a message is delimited on the pipe: 'ndjson'
// (one JSON object per line: ACP, Factory stream-jsonrpc) or 'content-length'
// (the LSP header framing vscode-jsonrpc writes: Copilot's headless server).
// `envelope(frame, kind)` lets a protocol add its own fields to every frame it
// sends; `kind` is 'request', 'response' or 'notification'.
export class JsonRpcPeer {
  constructor({
    write,
    trace = () => {},
    label,
    // A one-shot probe (packages/cli runtime-probe.mjs) has none.
    logger = null,
    idPrefix = 'rpc',
    framing = 'ndjson',
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
    defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    envelope = (frame) => frame,
    // Requests and notifications the process sends; replies never reach it.
    onMessage = () => {},
    // Every parsed frame, before it is routed. A reply settles its request in
    // a later microtask, after the frames behind it in the same chunk were
    // read; a protocol in which that order matters reads the reply here.
    onFrame = () => {},
    // One inbound frame grew past maxFrameBytes: the owner ends the process.
    onOverflow = () => {},
  }) {
    this.write = write;
    this.trace = trace;
    this.label = label;
    this.logger = logger;
    this.idPrefix = idPrefix;
    this.framing = framing;
    this.maxFrameBytes = maxFrameBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.envelope = envelope;
    this.onMessage = onMessage;
    this.onFrame = onFrame;
    this.onOverflow = onOverflow;
    this.pending = new Map();
    this.seq = 0;
    this.text = '';
    // A chunk can end inside a multi-byte character: decode across chunks.
    this.decoder = new StringDecoder('utf8');
    this.bytes = Buffer.alloc(0);
    this.closed = false;
  }

  _send(frame, kind, timeoutMs) {
    const body = JSON.stringify(this.envelope({ jsonrpc: '2.0', ...frame }, kind));
    this.write(this.framing === 'ndjson'
      ? `${body}\n`
      : `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`, timeoutMs);
    this.trace('out', body);
  }

  // The id the next request would get. A caller takes one first when the
  // process names the request by its id later on (Droid's queue notifications).
  nextId() {
    this.seq += 1;
    return `${this.idPrefix}-${this.seq}`;
  }

  // Resolves with the reply's result. A non-finite timeout waits for as long
  // as the process lives (a prompt that answers when its turn ends); a huge
  // finite one would overflow setTimeout and fire after 1 ms.
  request(method, params, timeoutMs = this.defaultTimeoutMs, id = this.nextId()) {
    if (this.closed) return Promise.reject(new Error(`${this.label} is disconnected`));
    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(timeoutMs)
        ? setTimeout(() => {
          this.pending.delete(id);
          const error = new Error(`${this.label} rpc timed out: ${method}`);
          error.rpcTimeout = true;
          error.method = method;
          error.timeoutMs = timeoutMs;
          reject(error);
        }, timeoutMs)
        : null;
      timer?.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._send({ id, method, ...(params !== undefined ? { params } : {}) }, 'request', timeoutMs);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  // Notifications and answers to the process's own requests are best effort:
  // nothing waits for them, and a process that is going away takes neither.
  notify(method, params) {
    try {
      this._send({ method, ...(params !== undefined ? { params } : {}) }, 'notification');
    } catch {}
  }

  // `reply` is { result } or { error }.
  respond(id, reply) {
    try { this._send({ id, ...reply }, 'response'); } catch {}
  }

  // The process is gone: every request still waiting fails with `error`, and
  // a request made from now on is refused.
  close(error) {
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  // A chunk of the process's stdout, as a string or a Buffer.
  read(chunk) {
    if (this.framing === 'ndjson') this._readLines(chunk);
    else this._readFramed(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
  }

  _overflow() {
    this.text = '';
    this.bytes = Buffer.alloc(0);
    this.onOverflow(new Error(`${this.label} stdout line exceeded local limit`));
  }

  _readLines(chunk) {
    this.text += Buffer.isBuffer(chunk) ? this.decoder.write(chunk) : String(chunk);
    let index;
    while ((index = this.text.indexOf('\n')) >= 0) {
      const line = this.text.slice(0, index);
      this.text = this.text.slice(index + 1);
      if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) { this._overflow(); return; }
      if (line.trim()) this._dispatch(line);
    }
    // What is left is one unfinished line: the bound is on that, not on how
    // many whole lines a chunk carried.
    if (Buffer.byteLength(this.text, 'utf8') > this.maxFrameBytes) this._overflow();
  }

  _readFramed(chunk) {
    this.bytes = this.bytes.length === 0 ? chunk : Buffer.concat([this.bytes, chunk]);
    for (;;) {
      const headerEnd = this.bytes.indexOf(HEADER_END);
      if (headerEnd < 0) {
        if (this.bytes.length > MAX_HEADER_BYTES) this._overflow();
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
        this._overflow();
        return;
      }
      const start = headerEnd + HEADER_END.length;
      if (this.bytes.length < start + length) return;
      const body = this.bytes.subarray(start, start + length).toString('utf8');
      this.bytes = this.bytes.subarray(start + length);
      this._dispatch(body);
    }
  }

  _dispatch(text) {
    this.trace('in', text);
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (!message || typeof message !== 'object') return;
    // One frame the owner cannot handle must not take the frames behind it.
    try {
      this.onFrame(message);
      if (message.id !== undefined && message.method === undefined) this._settle(message);
      else if (typeof message.method === 'string') this.onMessage(message);
    } catch (error) {
      this.logger?.warn(`${this.label}_line_error`, { error: safe(error) });
    }
  }

  _settle(message) {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (!message.error) {
      pending.resolve(message.result);
      return;
    }
    const error = new Error(message.error.message || `${this.label} rpc error`);
    error.code = message.error.code;
    error.data = message.error.data;
    pending.reject(error);
  }
}
