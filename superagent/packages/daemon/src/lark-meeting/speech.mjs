// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Volcengine speech over its public APIs, one key for both: streaming ASR 2.0
// (https://www.volcengine.com/docs/6561/1354869) and speech
// synthesis 3.0 or, for a 2.0 voice, 2.0.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';

const ASR_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async';
const ASR_RESOURCE = 'volc.seedasr.sauc.duration';
const TTS_URL = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
const TTS_RESOURCE = 'seed-tts-2.0';
const TTS3_URL = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
export const DEFAULT_SPEAKER = 'multi_male_yangguangqingnian_v3_uranus_bigtts';

// 16 kHz, 16-bit mono: 100 ms per packet.
const PACKET_BYTES = 3_200;
// The meeting may send nothing while everybody is quiet, and the recognizer
// needs silence to end a sentence, and packets to stay connected.
const QUIET_MS = 250;
const SILENCE = Buffer.alloc(6_400);
const RECONNECT_MS = [250, 1_000, 3_000, 10_000];
// Kept while the recognizer reconnects: the newest 10 s.
const MAX_BACKLOG_BYTES = 320_000;

function packet(type, flags, sequence, body) {
  const payload = gzipSync(body);
  const head = Buffer.from([0x11, (type << 4) | flags, 0x11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  head.writeInt32BE(sequence, 4);
  head.writeUInt32BE(payload.length, 8);
  return Buffer.concat([head, payload]);
}

export function parseAsrFrame(data) {
  let at = (data[0] & 0x0f) * 4;
  const type = data[1] >> 4;
  if (data[1] & 0x01) at += 4;
  const code = type === 0x0f ? data.readUInt32BE(at) : null;
  if (type === 0x0f) at += 4;
  else if (type !== 0x09) return {};
  const size = data.readUInt32BE(at);
  let body = data.subarray(at + 4, at + 4 + size);
  if ((data[2] & 0x0f) === 1 && body.length) body = gunzipSync(body);
  if (code !== null) return { error: `speech recognition error ${code}: ${body.toString().slice(0, 300)}` };
  return { result: body.length ? JSON.parse(body.toString()).result ?? {} : {} };
}

// Recognizes for as long as it is open, over one connection after another.
// onText(kind, text): `partial` is the sentence so far, `final` a whole one.
export class Recognizer {
  constructor({ apiKey, hotwords = [], onText, logger, WebSocketImpl = globalThis.WebSocket }) {
    Object.assign(this, { apiKey, hotwords, onText, logger, WebSocketImpl });
    this.backlog = Buffer.alloc(0);
    this.failures = 0;
    this.open();
  }

  open() {
    const socket = new this.WebSocketImpl(ASR_URL, { headers: {
      'X-Api-Key': this.apiKey, 'X-Api-Resource-Id': ASR_RESOURCE, 'X-Api-Request-Id': randomUUID(),
      'X-Api-Connect-Id': randomUUID(), 'X-Api-Sequence': '-1',
    } });
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    this.ready = false;
    this.sequence = 1;
    this.finals = 0;
    this.partial = '';
    let problem = '';
    const openedAt = Date.now();
    socket.addEventListener('open', () => socket.send(packet(1, 1, this.sequence++, JSON.stringify({
      user: { uid: 'ov-superagent' },
      audio: { format: 'pcm', codec: 'raw', rate: 16_000, bits: 16, channel: 1 },
      request: {
        model_name: 'bigmodel', enable_itn: true, enable_punc: true, show_utterances: true,
        enable_nonstream: true, end_window_size: 400, result_type: 'full',
        corpus: { context: JSON.stringify({ hotwords: this.hotwords.map((word) => ({ word })) }) },
      },
    }))));
    socket.addEventListener('message', ({ data }) => {
      try {
        const { error, result } = parseAsrFrame(Buffer.from(data));
        if (error) throw new Error(error);
        this.ready = true;
        if (result) this.read(result);
        this.flush();
      } catch (error) {
        problem = error.message;
        socket.close();
      }
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', () => {
      clearTimeout(this.quiet);
      this.ready = false;
      if (this.closed) return;
      this.failures = Date.now() - openedAt > 30_000 ? 0 : this.failures + 1;
      this.logger.warn('meeting_asr_reconnecting', { reason: problem || 'connection closed', failures: this.failures });
      this.retry = setTimeout(() => this.open(), RECONNECT_MS[Math.min(this.failures, RECONNECT_MS.length - 1)]);
    });
  }

  // Results repeat every sentence of the connection; each final is told once.
  read({ utterances = [] }) {
    const finals = utterances.filter((item) => item.definite);
    for (const item of finals.slice(this.finals)) this.onText('final', String(item.text ?? '').trim());
    this.finals = finals.length;
    const text = finals.length < utterances.length ? String(utterances.at(-1).text ?? '').trim() : '';
    if (text && text !== this.partial) this.onText('partial', text);
    this.partial = text;
  }

  feed(pcm) {
    this.backlog = Buffer.concat([this.backlog, pcm]);
    if (this.backlog.length > MAX_BACKLOG_BYTES) this.backlog = this.backlog.subarray(-MAX_BACKLOG_BYTES);
    this.flush();
  }

  flush() {
    if (!this.ready || this.socket.readyState !== 1) return;
    while (this.backlog.length >= PACKET_BYTES) {
      this.socket.send(packet(2, 1, this.sequence++, this.backlog.subarray(0, PACKET_BYTES)));
      this.backlog = this.backlog.subarray(PACKET_BYTES);
    }
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => this.feed(SILENCE), QUIET_MS);
  }

  close() {
    this.closed = true;
    clearTimeout(this.quiet);
    clearTimeout(this.retry);
    this.socket.close();
  }
}

// The account allows about ten syntheses at once, shared by everything on the key.
const BUSY = 45000292;
const BUSY_RETRY_MS = [300, 800, 1_500];

async function* lines(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    const parts = (buffer + decoder.decode(chunk, { stream: true })).split('\n');
    buffer = parts.pop();
    yield* parts.filter((line) => line.trim());
  }
  if (buffer.trim()) yield buffer;
}

// Whether what a voice says in one session follows on in manner and pitch.
export const followsOn = (speaker) => speaker.includes('_v3_');

// The request for one sentence. A voice belongs to one model: 3.0 voices have
// _v3_ in their id and an API of their own.
// `tone` ({ instruction, tag }) is how a 3.0 voice says it; a 2.0 one goes without both.
// Requests of one `session` follow on from each other in manner and pitch.
function ttsRequest(text, speaker, apiKey, tone, session) {
  if (followsOn(speaker)) {
    return [`${TTS3_URL}/${encodeURIComponent(speaker)}/streaming`, { 'X-Api-Key': apiKey, 'X-Request-Id': randomUUID() },
      { model_id: 'doubao-seed-tts-3.0', text: tone?.tag ? `[${tone.tag}]${text}` : text, output_format: { format: 'pcm', sample_rate: 24_000 },
        ...(session ? { session_id: session } : {}), ...(tone ? { voice_settings: { instructions: [tone.instruction] } } : {}), enable_inline_tag: Boolean(tone?.tag), enable_subtitle: true }];
  }
  return [TTS_URL, { 'X-Api-Key': apiKey, 'X-Api-Resource-Id': TTS_RESOURCE, 'X-Api-Request-Id': randomUUID() },
    { user: { uid: 'ov-superagent' }, req_params: { text, speaker, audio_params: { format: 'pcm', sample_rate: 24_000, enable_subtitle: true } } }];
}

// The sentence as 24 kHz, 16-bit mono PCM, in the chunks it arrives in.
// onWords([{ text, words: [{ word, endTime }] }]) gets when each word is said, in
// seconds from the start, once the audio is complete; a 3.0 voice's `text` has
// numbers the way they are read.
export async function* synthesize(text, { apiKey, speaker, tone, session, signal, onWords = () => {}, fetchImpl = globalThis.fetch }) {
  const [url, headers, body] = ttsRequest(text, speaker || DEFAULT_SPEAKER, apiKey, tone, session);
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchImpl(url, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const timed = [];
    let busy = response.status === 429 && attempt < BUSY_RETRY_MS.length;
    if (busy) await response.body?.cancel();
    else if (!response.ok) throw new Error(`speech synthesis HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    else {
      for await (const line of lines(response.body)) {
        const event = JSON.parse(line);
        const { code, message, data, audio, error } = event;
        const part = event.sentence ?? event;
        if (part.words?.length) timed.push(part);
        if (error) throw new Error(`speech synthesis error ${error.code}: ${error.message}`);
        if (code === BUSY && attempt < BUSY_RETRY_MS.length) busy = true;
        else if (code && code !== 20000000) throw new Error(`speech synthesis error ${code}: ${message}`);
        else if (data || audio) yield Buffer.from(data || audio, 'base64');
      }
    }
    if (!busy) {
      if (timed.length) onWords(timed);
      return;
    }
    await sleep(BUSY_RETRY_MS[attempt], undefined, { signal });
  }
}
