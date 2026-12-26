// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The audio of one Feishu/Lark meeting, in and out: a WebSocket of binary
// frames, each a protobuf envelope around one ClientEvent or ServerEvent. Audio
// is 24 kHz signed 16-bit mono both ways; what comes in is the mix of everybody
// but the bot. An endpoint URL and a session id are good for one connection.
import { randomUUID } from 'node:crypto';

const SERVICE = 33555721;
const HANDSHAKE_MS = 15_000;
// The meeting accepts audio a moment after the session is up and says when.
// Silence for this long means it already does.
const SPEAKABLE_AFTER_MS = 3_000;
const REPLACED = 4500;

function varint(value) {
  let rest = BigInt(value);
  const bytes = [];
  do {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest ? low | 0x80 : low);
  } while (rest);
  return Buffer.from(bytes);
}

// Fields as [number, value]: a string or Buffer is length-delimited, a number
// or bigint a varint.
export function encode(fields) {
  return Buffer.concat(fields.flatMap(([number, value]) => {
    if (typeof value === 'number' || typeof value === 'bigint') return [varint(number << 3), varint(value)];
    const bytes = Buffer.from(value);
    return [varint((number << 3) | 2), varint(bytes.length), bytes];
  }));
}

// { number: value }, a varint as BigInt and the last of a repeated field.
export function decode(bytes) {
  const fields = {};
  let at = 0;
  const take = (length) => {
    if (at + length > bytes.length) throw new Error('truncated meeting frame');
    at += length;
    return bytes.subarray(at - length, at);
  };
  const next = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = take(1)[0];
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    throw new Error('invalid meeting frame');
  };
  while (at < bytes.length) {
    const tag = Number(next());
    const wire = tag & 7;
    if (wire === 0) fields[tag >> 3] = next();
    else if (wire === 2) fields[tag >> 3] = take(Number(next()));
    else if (wire === 1) take(8);
    else if (wire === 5) take(4);
    else throw new Error('invalid meeting frame');
  }
  return fields;
}

const text = (value) => value?.toString() ?? '';

export class MeetingAudio {
  constructor({ onAudio, onSpeakable = () => {}, WebSocketImpl = globalThis.WebSocket }) {
    Object.assign(this, { onAudio, onSpeakable, WebSocketImpl });
    this.sequence = 0;
    this.session = 0n;
    this.speakable = false;
  }

  // Resolves once the session is up; `closed` then settles when it ends, with
  // { replaced } when another connection took the meeting's audio over.
  async connect(url) {
    const ready = Promise.withResolvers();
    const closed = Promise.withResolvers();
    this.closed = closed.promise;
    const socket = new this.WebSocketImpl(url);
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    let reason = 'connection closed';
    const timer = setTimeout(() => ready.reject(new Error('meeting audio did not connect in time')), HANDSHAKE_MS);
    let speakable = null;
    const format = encode([[1, 'audio/pcm'], [2, 's16le'], [3, 24_000]]);
    socket.addEventListener('open', () => this.send('session.create', 10,
      encode([[1, encode([[1, encode([[1, format], [2, format]])]])]])));
    socket.addEventListener('message', ({ data }) => {
      if (typeof data === 'string') return;
      try {
        const frame = decode(Buffer.from(data));
        // Other frame types are the gateway's own pings and acks.
        if (frame[12] || !frame[8]?.length) return;
        const event = decode(frame[8]);
        const type = text(event[1]);
        if (type === 'session.created') {
          this.session = event[3] ?? 0n;
          speakable = setTimeout(() => this.setSpeakable(true), SPEAKABLE_AFTER_MS);
          ready.resolve();
        } else if (type === 'audio.downstream.delta') {
          const pcm = decode(event[20] ?? Buffer.alloc(0))[6];
          if (pcm) this.onAudio(pcm);
        } else if (type === 'session.upstream_state.changed') {
          clearTimeout(speakable);
          const state = decode(event[31] ?? Buffer.alloc(0));
          this.setSpeakable(Boolean(state[2]), text(state[3]));
        } else if (type === 'session.closed') {
          reason = 'session closed';
          socket.close();
        } else if (type === 'error') {
          const error = decode(event[90] ?? Buffer.alloc(0));
          reason = `error ${error[2] ?? 0}: ${text(error[3])}`;
          this.replaced = Number(error[2] ?? 0) === REPLACED;
          if (!error[4]) socket.close();
        }
      } catch (error) {
        reason = error.message;
        socket.close();
      }
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', () => {
      clearTimeout(timer);
      clearTimeout(speakable);
      this.setSpeakable(false, reason);
      ready.reject(new Error(`meeting audio: ${reason}`));
      closed.resolve({ reason, replaced: Boolean(this.replaced) });
    });
    try {
      await ready.promise;
    } catch (error) {
      socket.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  setSpeakable(speakable, reason = '') {
    if (speakable === this.speakable && !reason) return;
    this.speakable = speakable;
    this.onSpeakable(speakable, reason);
  }

  // The empty message id and the zero ids are required: the gateway refuses
  // audio frames without them.
  send(type, field, payload, eventId = randomUUID()) {
    if (this.socket?.readyState !== 1) return;
    this.sequence += 1;
    const event = encode([[1, type], [2, eventId], [3, this.session], [4, new Date().toISOString()], [field, payload]]);
    this.socket.send(encode([[1, this.sequence], [2, 0], [3, SERVICE], [4, 1], [6, 'binary'],
      [7, 'application/x-protobuf'], [8, event], [9, ''], [11, ''], [12, 0]]));
  }

  play(pcm) { this.send('audio.upstream.append', 11, encode([[1, pcm]]), ''); }

  // Drops what the meeting still has buffered of the bot's voice.
  clear() { this.send('audio.upstream.clear', 12, ''); }

  close() {
    this.send('session.close', 13, encode([[1, 1]]));
    this.socket?.close();
  }
}
