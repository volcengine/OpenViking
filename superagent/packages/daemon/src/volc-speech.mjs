// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from './platform/index.mjs';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import WebSocket from 'ws';

const ASR = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream';
const TTS = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/';
const MAX_RESPONSE = 1024 * 1024;
const PCM_CHUNK = 6400; // 200 ms, mono s16le at 16 kHz
const MAX_PCM = 65 * 32000;

export async function decodeVoice(file) {
  // Force the demuxer and disable network inputs. No second recording on disk.
  const { stdout } = await promisify(execFile)('ffmpeg', [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'ogg', '-i', file,
    '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1',
  ], { timeout: 10000, maxBuffer: MAX_PCM, encoding: 'buffer',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  if (!stdout.length) throw new Error('Empty voice');
  return stdout;
}

// Volcengine SAUC v1 framing. Flags 1/3 carry a signed sequence. The last
// audio packet carries a negative sequence. No compression on upload.
function packet(type, sequence, bytes) {
  const head = Buffer.from([0x11, type << 4 | (sequence < 0 ? 3 : 1), type === 1 ? 0x10 : 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0]);
  head.writeInt32BE(sequence, 4);
  head.writeUInt32BE(bytes.length, 8);
  return Buffer.concat([head, bytes]);
}

function response(frame) {
  if (frame.length < 8 || frame[0] !== 0x11 || frame[1] >> 4 !== 9) throw new Error('ASR rejected request');
  const flags = frame[1] & 15;
  const offset = 4 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
  if (frame.readUInt32BE(offset) !== frame.length - offset - 4) throw new Error('Truncated ASR result');
  const body = frame.subarray(offset + 4);
  const data = JSON.parse((frame[2] & 15) === 1 ? gunzipSync(body, { maxOutputLength: MAX_RESPONSE }) : body);
  const result = (data.payload_msg ?? data).result;
  const text = Array.isArray(result) ? result.map(item => item.text).join('') : result?.text;
  return { final: Boolean(flags & 2) || data.is_last_package === true, text: text?.trim() };
}

export function recognize(pcm, { apiKey, resourceId }, { Socket = WebSocket, interval = 200 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new Socket(ASR, { handshakeTimeout: 8000, maxPayload: MAX_RESPONSE, headers: {
      'X-Api-Key': apiKey, 'X-Api-Resource-Id': resourceId, 'X-Api-Request-Id': randomUUID(),
    } });
    let offset = 0;
    let seq = 1;
    let timer;
    let done = false;
    const deadline = setTimeout(() => finish(), 20_000 + Math.ceil(pcm.length / 32));
    function finish(text) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(timer);
      ws.terminate();
      if (text) resolve(text);
      else reject(new Error('No final ASR transcript'));
    }
    function send() {
      if (done) return;
      const bytes = pcm.subarray(offset, offset + PCM_CHUNK);
      offset += bytes.length;
      const last = offset === pcm.length;
      seq++;
      try {
        ws.send(packet(2, last ? -seq : seq, bytes));
        if (!last) timer = setTimeout(send, interval);
      } catch { finish(); }
    }
    ws.on('error', () => finish());
    ws.on('close', () => finish());
    ws.on('open', () => {
      const request = { user: { uid: randomUUID() }, audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
        request: { model_name: 'bigmodel', enable_punc: true, result_type: 'full' } };
      try {
        ws.send(packet(1, seq, Buffer.from(JSON.stringify(request))));
        send();
      } catch { finish(); }
    });
    ws.on('message', (bytes) => {
      try {
        const result = response(bytes);
        if (result.final) finish(offset === pcm.length && result.text);
      } catch { finish(); }
    });
  });
}

// JSONL records may span HTTP chunks. Discard partial audio on any error.
// Limit the entire encoded response, including malformed lines without LF.
export async function synthesize(text, { apiKey, voiceId }, request = fetch) {
  const result = await request(TTS + encodeURIComponent(voiceId) + '/streaming', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey, 'X-Request-Id': randomUUID() },
    // Seed TTS 3.0: keep inline tags on and use the full tag set. The default
    // fidelity_boost=true would silently ignore tags outside the 36-tag set.
    body: JSON.stringify({ text, model_id: 'doubao-seed-tts-3.0', output_format: { format: 'ogg_opus', sample_rate: 48000 },
      enable_inline_tag: true, fidelity_boost: false }),
  });
  if (!result.ok) throw new Error('TTS request failed');
  const chunks = [];
  let pending = '';
  let size = 0;
  let final = false;
  function read(line) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (final || event.event === 'error') throw new Error('TTS error');
    if (event.event === 'audio') {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(event.audio ?? '')) throw new Error('Invalid audio');
      chunks.push(Buffer.from(event.audio, 'base64'));
    }
    if (event.event === 'final') {
      if (event.reason !== 'TTS_STREAM_FINAL_REASON_CLOSED') throw new Error('Incomplete synthesis');
      final = true;
    }
  }
  for await (const bytes of result.body) {
    size += bytes.length;
    if (size > 8 * MAX_RESPONSE) throw new Error('TTS response too large');
    const lines = (pending + Buffer.from(bytes).toString('utf8')).split('\n');
    pending = lines.pop();
    for (const line of lines) read(line);
  }
  read(pending);
  if (!final || !chunks.length) throw new Error('Incomplete synthesis');
  return Buffer.concat(chunks);
}
