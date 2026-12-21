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
// A line holding no non-whitespace character (an empty keep-alive line) is
// skipped, as `line.trim()` decided before; the test is allocation-free.
const NON_WHITESPACE = /\S/;
// One code unit outside ASCII: such a chunk pays for exact byte counting, an
// ASCII chunk's byte length is its string length.
const NON_ASCII = /[^\x00-\x7F]/;
// The default trace is the no-op: a peer can skip serializing a structured
// frame for tracing when its owner did not ask for a trace. It is exported so
// the engine's untraced callback is the same function and is recognized.
export const NO_TRACE = () => {};

function hasContent(line) {
  // A frame starts with an ASCII non-space in practice: one code unit decides
  // it; anything else (including a whitespace line that is not ASCII) falls
  // back to the exact `\S` test `line.trim()` made.
  if (line.length === 0) return false;
  const first = line.charCodeAt(0);
  if (first > 0x20 && first < 0x7f) return true;
  return NON_WHITESPACE.test(line);
}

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
    trace = NO_TRACE,
    label,
    // A one-shot probe (packages/cli runtime-probe.mjs) has none.
    logger = null,
    idPrefix = 'rpc',
    framing = 'ndjson',
    // The write seam takes the frame's value, not its text (the DSH driver's
    // peer over a shared client): `_send` then skips encoding the text that
    // nothing would read. A trace still gets the JSON it records.
    structuredWrite = false,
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
    this.traces = trace !== NO_TRACE;
    this.structuredWrite = structuredWrite === true;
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
    // The unfinished line: the decoded chunks that arrived without a newline
    // yet, and their byte count. Keeping chunks instead of re-concatenating a
    // growing string makes one big frame arriving in many chunks O(bytes)
    // instead of O(bytes × chunks).
    this.partial = [];
    this.partialBytes = 0;
    // A string chunk can end between the two code units of a surrogate pair.
    // The pair is 4 UTF-8 bytes while each lone half is 3, so the half waits
    // here until the next chunk says whether it is a pair or a lone unit.
    this.carry = '';
    // A chunk can end inside a multi-byte character: decode across chunks.
    this.decoder = new StringDecoder('utf8');
    this.bytes = Buffer.alloc(0);
    this.closed = false;
  }

  _send(frame, kind, timeoutMs) {
    // The value is handed alongside the text: a transport that reissues frames
    // to a runtime we already own (the DSH lease) can use it instead of parsing
    // the text back; one that writes to a child process ignores it.
    const enveloped = this.envelope({ jsonrpc: '2.0', ...frame }, kind);
    if (this.structuredWrite) {
      // No text is produced: the seam carries the value. A trace still gets the
      // JSON text it records, and only when tracing is on.
      this.write('', timeoutMs, enveloped);
      if (this.traces) this.trace('out', JSON.stringify(enveloped));
      return;
    }
    const body = JSON.stringify(enveloped);
    this.write(this.framing === 'ndjson'
      ? `${body}\n`
      : `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`, timeoutMs, enveloped);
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
    this.partial = [];
    this.partialBytes = 0;
    this.carry = '';
    this.bytes = Buffer.alloc(0);
    this.onOverflow(new Error(`${this.label} stdout line exceeded local limit`));
  }

  _readLines(chunk) {
    let text;
    if (Buffer.isBuffer(chunk)) {
      text = this.decoder.write(chunk);
      if (this.carry.length > 0) {
        // A byte producer cannot complete a pair a string producer split: the
        // text path encoded the lone half as 3 bytes, so charge exactly that.
        this.partial.push(this.carry);
        this.partialBytes += Buffer.byteLength(this.carry, 'utf8');
        this.carry = '';
        if (this.partialBytes > this.maxFrameBytes) { this._overflow(); return; }
      }
    } else {
      text = String(chunk);
      if (this.carry.length > 0) {
        if (text.length === 0) return;
        text = this.carry + text;
        this.carry = '';
      }
      // Hold a trailing high surrogate back instead of charging it 3 bytes:
      // with its mate the character is 4 bytes, and counting it early would
      // overflow a frame that is exactly at the bound.
      const last = text.charCodeAt(text.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        this.carry = text.slice(-1);
        text = text.slice(0, -1);
      }
    }
    // The byte bound is tracked as the bytes arrive: an ASCII chunk's byte
    // length is its length, and only a chunk with a code unit outside ASCII
    // pays for encoding. A complete line is then bounded without encoding the
    // whole line again, which is what made a big frame arriving in many chunks
    // cost O(bytes x chunks).
    const ascii = !NON_ASCII.test(text);
    const bytesOf = ascii ? (value) => value.length : (value) => Buffer.byteLength(value, 'utf8');
    let start = 0;
    let newline = text.indexOf('\n');
    while (newline >= 0) {
      const piece = text.slice(start, newline);
      start = newline + 1;
      newline = text.indexOf('\n', start);
      if (this.partial.length === 0) {
        if (bytesOf(piece) > this.maxFrameBytes) { this._overflow(); return; }
        if (hasContent(piece)) this._dispatch(piece);
        continue;
      }
      this.partial.push(piece);
      const line = this.partial.join('');
      const lineBytes = this.partialBytes + bytesOf(piece);
      this.partial = [];
      this.partialBytes = 0;
      if (lineBytes > this.maxFrameBytes) { this._overflow(); return; }
      if (hasContent(line)) this._dispatch(line);
    }
    // What is left is one unfinished line: the bound is on that, not on how
    // many whole lines a chunk carried.
    if (start < text.length) {
      const tail = text.slice(start);
      this.partial.push(tail);
      this.partialBytes += bytesOf(tail);
      if (this.partialBytes > this.maxFrameBytes) this._overflow();
    }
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
    this._route(message);
  }

  // Deliver one frame the transport already parsed (a shared client hands its
  // notifications over as values, not as bytes). The routing is exactly the
  // one `_dispatch` does after its parse; the trace records the same JSON text
  // the text path would have recorded, and only when tracing is on.
  //
  // The value is trusted to be already bounded: its producer is the shared
  // client's peer, which parsed it out of a line it bounded against the same
  // `maxFrameBytes` (both peers use DSH_FRAME_LIMIT_BYTES). Re-encoding the
  // value here just to measure it would add back the O(bytes) encode this seam
  // exists to remove. `read()` still enforces the bound on bytes it receives.
  accept(message) {
    if (!message || typeof message !== 'object') return;
    if (this.traces) this.trace('in', JSON.stringify(message));
    this._route(message);
  }

  _route(message) {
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
