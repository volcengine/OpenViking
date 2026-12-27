// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Short openers, said at once while the first sentence of a reply is still
// being synthesized. The agent writes one with each reply, words and tone. One
// that was said before is on disk and plays now; a new one is made for the next
// time, and the closest one there is stands in. The least used make room.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { OVArchive } from '../ov-archive.mjs';
import { OVConnection, readOVConfig } from '../ov-connection.mjs';
import { DEFAULT_SPEAKER, synthesize } from './speech.mjs';
import { overlap } from './text.mjs';

// How each tone is asked for. A direction in words keeps the voice closer to
// its own pitch than an audio tag does; only a tag makes a sound without words.
export const TONES = {
  平和: { instruction: '平和、自然地开口' },
  思考: { instruction: '边想边说，有点迟疑' },
  专注: { instruction: '专注，边看边说' },
  轻快: { instruction: '轻快，带一点笑意' },
  恍然: { instruction: '恍然大悟' },
  抱歉: { instruction: '有点不好意思' },
  为难: { instruction: '有点为难' },
  认真: { instruction: '认真、慎重' },
  轻笑: { instruction: '轻快，带一点笑意', tag: 'chuckles' },
};
const NEUTRAL = [['嗯，是这样。', '平和'], ['那个，是这样。', '平和']]; // any reply may follow these
const SEEDS = [...NEUTRAL, ['嗯，我想想。', '思考'], ['嗯，怎么说呢。', '思考'], ['我看看啊。', '专注'], ['OK，我看一下。', '专注'],
  ['好，没问题。', '轻快'], ['行，明白了。', '轻快'], ['哦，你说这个啊。', '恍然'], ['啊，不好意思。', '抱歉'], ['呃，这个嘛。', '为难']];

const bare = (text) => text.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
const idOf = (text, tone) => createHash('sha256').update(`${bare(text)}|${tone}`).digest('hex').slice(0, 16);
const MAX_CHARS = 12; // longer than this, it is no opener
const ALIKE = 0.6; // of the words asked for, for another opener of that tone to stand in
const KEEP = 40; // openers per voice
const STALE_USES = 8; // heard this often, the same recording is noticed: make another
const TAKES = 3;
const MAX_OFF = 3; // semitones from the voice's own pitch; its sentences stay within two
const MAX_SECONDS = 1.8;
const REFERENCE = '我刚查完了，结果已经发到你的私聊里。';
const RETRY_MS = 60_000;

const QUIET = 100; // of 32768: nothing below this is a word, not even its end
const LEAD = 24 * 20; // samples kept before the words
const PAUSE = 24 * 400; // and after them: run into the reply, the two sound cut together
// Synthesis makes short phrases up to 6 dB softer than sentences; this is the
// level of a sentence, measured over the 20 ms windows that have speech in them.
const LEVEL = 2_400;
const WINDOW = 480;
const VOICED = 300;
const PEAK = 28_000;

const samples = (pcm) => Int16Array.from({ length: pcm.length >> 1 }, (_, index) => pcm.readInt16LE(index * 2));

// 24 kHz, 16-bit mono: the words as loud as a reply, then a pause.
export function shape(pcm) {
  const input = samples(pcm);
  const start = input.findIndex((sample) => Math.abs(sample) >= QUIET);
  if (start < 0) return Buffer.alloc(0);
  const end = input.findLastIndex((sample) => Math.abs(sample) >= QUIET) + 1;
  const powers = [];
  for (let at = start; at < end; at += WINDOW) {
    const part = input.subarray(at, Math.min(end, at + WINDOW));
    powers.push(part.reduce((sum, sample) => sum + sample * sample, 0) / part.length);
  }
  const voiced = powers.filter((power) => power > VOICED ** 2);
  const level = Math.sqrt(voiced.reduce((sum, power) => sum + power, 0) / voiced.length);
  const peak = input.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
  const gain = voiced.length ? Math.min(LEVEL / level, PEAK / peak) : 1;
  const words = input.subarray(Math.max(0, start - LEAD), end);
  const output = Buffer.alloc((words.length + PAUSE) * 2);
  words.forEach((sample, index) => output.writeInt16LE(Math.round(sample * gain), index * 2));
  return output;
}

// The median pitch in Hz, 0 without any: autocorrelation at 6 kHz, 65 to 350 Hz.
export function pitch(pcm) {
  const input = samples(pcm);
  const low = Float64Array.from({ length: input.length >> 2 }, (_, i) => (input[i * 4] + input[i * 4 + 1] + input[i * 4 + 2] + input[i * 4 + 3]) / 4);
  const found = [];
  for (let at = 0; at + 480 <= low.length; at += 120) {
    const part = low.subarray(at, at + 480);
    const mean = part.reduce((sum, value) => sum + value, 0) / 480;
    const similar = (lag) => {
      let sum = 0;
      let left = 0;
      let right = 0;
      for (let i = 0; i + lag < 480; i += 1) {
        const [a, b] = [part[i] - mean, part[i + lag] - mean];
        sum += a * b;
        left += a * a;
        right += b * b;
      }
      return sum / Math.sqrt(left * right || 1);
    };
    if (Math.sqrt(part.reduce((sum, value) => sum + value * value, 0) / 480) < VOICED) continue;
    const scores = Array.from({ length: 76 }, (_, index) => similar(index + 17));
    const best = Math.max(...scores);
    // The shortest lag about as good as the best: its multiples score alike.
    if (best > 0.5) {
      let index = scores.findIndex((score) => score > best * 0.9);
      while (scores[index + 1] > scores[index]) index += 1;
      found.push(6_000 / (index + 17));
    }
  }
  return found.sort((a, b) => a - b)[found.length >> 1] ?? 0;
}

// One record per opener in the owner's OpenViking; the sound stays on disk.
export class FillerRecords extends OVArchive {
  static fromConfigFile(file, options) {
    return new FillerRecords(new OVConnection(readOVConfig(file)), { ...options, kind: 'meeting_fillers' });
  }

  uri(speaker, id) { return `viking://~/resources/meeting-fillers/${speaker}/${id}.md`; }

  put(speaker, clip, file) {
    return this.write(this.uri(speaker, clip.id), `# 会议垫话：${clip.text}\n\n- 语气：${clip.tone}（${TONES[clip.tone].instruction}）\n`
      + `- 音色：${speaker}\n- 生成：${new Date(clip.madeAt).toISOString()}\n- 本地音轨：${file}（24 kHz 16-bit 单声道 PCM）\n`);
  }

  drop(speaker, id) {
    return this.connection.delete(`/api/v1/fs?uri=${encodeURIComponent(this.uri(speaker, id))}`)
      .catch((error) => { if (error.httpStatus !== 404) throw error; });
  }
}

export class Fillers {
  constructor({ speech, logger, dir, records = null, synthesizer = synthesize, seeds = SEEDS, neutral = NEUTRAL, keep = KEEP }) {
    Object.assign(this, { speech, logger, dir, records, synthesizer, seeds, keep });
    this.neutral = new Set(neutral.map(([text, tone]) => idOf(text, tone)));
    this.voices = new Map(); // speaker => { reference, clips, gone, wanted, last }
  }

  voice(speaker) {
    const key = speaker || DEFAULT_SPEAKER;
    let voice = this.voices.get(key);
    if (voice) return voice;
    voice = { key, dir: path.join(this.dir, key), reference: 0, clips: [], gone: [], wanted: [], last: null, failedAt: -Infinity };
    this.voices.set(key, voice);
    try {
      const { reference, clips, gone } = JSON.parse(fs.readFileSync(path.join(voice.dir, 'index.json'), 'utf8'));
      const there = clips.flatMap((clip) => {
        try { return [{ ...clip, pcm: fs.readFileSync(path.join(voice.dir, `${clip.id}.pcm`)) }]; } catch { return []; }
      });
      Object.assign(voice, { reference, gone, clips: there });
    } catch (error) { if (error.code !== 'ENOENT') this.logger.warn('meeting_fillers_unreadable', { error }); }
    // The first ones; later only those that any reply may follow, should they be lost.
    for (const [text, tone] of this.seeds) {
      const id = idOf(text, tone);
      if ((!voice.clips.length || this.neutral.has(id)) && !voice.clips.some((clip) => clip.id === id)) voice.wanted.push({ id, text, tone });
    }
    return voice;
  }

  save(voice) {
    fs.mkdirSync(voice.dir, { recursive: true, mode: 0o700 });
    const file = path.join(voice.dir, 'index.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ reference: voice.reference, gone: voice.gone, clips: voice.clips.map(({ pcm, ...clip }) => clip) }), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  async speak(voice, text, tone) {
    const parts = [];
    for await (const chunk of this.synthesizer(text, { ...this.speech, speaker: voice.key, tone })) parts.push(chunk);
    return Buffer.concat(parts);
  }

  // The take closest to how the voice speaks a sentence: on so few words, its
  // pitch wanders far enough to sound like somebody else.
  async take(voice, { text, tone }) {
    voice.reference ||= pitch(await this.speak(voice, REFERENCE));
    let best = null;
    for (let count = 0; count < TAKES && !(best?.off <= MAX_OFF); count += 1) {
      const pcm = shape(await this.speak(voice, text, TONES[tone]));
      if (!pcm.length) continue;
      const hz = pitch(pcm);
      const long = Math.max(0, (pcm.length / 2 - PAUSE) / 24_000 - MAX_SECONDS);
      const off = (hz && voice.reference ? Math.abs(12 * Math.log2(hz / voice.reference)) : MAX_OFF) + long * 5;
      if (!best || off < best.off) best = { pcm, off };
    }
    return best;
  }

  // Makes what is wanted, one at a time, so that a reply never lacks a slot.
  async load(speaker) {
    const voice = this.voice(speaker);
    if (voice.loading || Date.now() - voice.failedAt < RETRY_MS) return;
    voice.loading = true;
    try {
      while (voice.wanted.length) {
        const [{ id, text, tone }] = voice.wanted;
        const made = await this.take(voice, { text, tone });
        voice.wanted.shift();
        if (!made) continue;
        voice.clips = voice.clips.filter((clip) => clip.id !== id);
        voice.clips.push({ id, text, tone, uses: 0, madeAt: Date.now(), usedAt: Date.now(), pcm: made.pcm });
        const spare = voice.clips.filter((clip) => clip.id !== id && !this.neutral.has(clip.id)).sort((a, b) => a.usedAt - b.usedAt);
        const gone = spare.slice(0, Math.max(0, voice.clips.length - this.keep));
        voice.clips = voice.clips.filter((clip) => !gone.includes(clip));
        voice.gone = [...voice.gone.filter((item) => item !== id), ...gone.map((clip) => clip.id)];
        fs.mkdirSync(voice.dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(voice.dir, `${id}.pcm`), made.pcm, { mode: 0o600 });
        this.save(voice);
        for (const clip of gone) fs.rmSync(path.join(voice.dir, `${clip.id}.pcm`), { force: true });
      }
    } catch (error) {
      voice.failedAt = Date.now();
      this.logger.warn('meeting_fillers_failed', { error });
    }
    await this.record(voice);
    voice.loading = false;
    if (voice.wanted.length) await this.load(speaker); // asked for in the meantime
  }

  // What OpenViking does not take now is told again after the next change.
  async record(voice) {
    if (!this.records) return;
    try {
      for (const clip of voice.clips.filter((item) => !item.recorded)) {
        await this.records.put(voice.key, clip, path.join(voice.dir, `${clip.id}.pcm`));
        clip.recorded = true;
      }
      while (voice.gone.length) {
        await this.records.drop(voice.key, voice.gone[0]);
        voice.gone.shift();
      }
      this.save(voice);
    } catch (error) { this.logger.warn('meeting_fillers_unrecorded', { error }); }
  }

  // The opener asked for, or the closest one there is; null before any is made.
  pick(speaker, text = '', tone = '平和') {
    const voice = this.voice(speaker);
    const words = bare(text);
    const asked = words && [...words].length <= MAX_CHARS && Object.hasOwn(TONES, tone);
    const id = asked && idOf(text, tone);
    const alike = (clip) => overlap(words, bare(clip.text)) / Math.max(words.length, bare(clip.text).length);
    const choice = asked && (voice.clips.find((clip) => clip.id === id) ?? voice.clips.find((clip) => bare(clip.text) === words)
      ?? voice.clips.filter((clip) => clip.tone === tone && alike(clip) >= ALIKE).sort((a, b) => alike(b) - alike(a))[0]);
    const neutral = voice.clips.filter((clip) => this.neutral.has(clip.id));
    const others = neutral.filter((clip) => clip !== voice.last || neutral.length === 1);
    const clip = choice || others[Math.floor(Math.random() * others.length)] || null;
    const want = (item) => { if (!voice.wanted.some((other) => other.id === item.id)) voice.wanted.push(item); };
    if (asked && clip?.id !== id) want({ id, text: text.replace(/[[\]<>\n]+/g, '').trim(), tone });
    if (clip) {
      voice.last = clip;
      clip.uses += 1;
      clip.usedAt = Date.now();
      if (clip.uses >= STALE_USES) want({ id: clip.id, text: clip.text, tone: clip.tone });
    }
    void this.load(speaker);
    return clip;
  }
}
