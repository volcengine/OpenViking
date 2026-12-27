// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Short openers, synthesized ahead of time, that are said at once while the
// first sentence of a reply is still being synthesized. They promise nothing
// and agree to nothing, because any reply may follow.
import { DEFAULT_SPEAKER, synthesize } from './speech.mjs';

export const FILLERS = ['嗯，我看看啊。', 'OK，我看一下。', '嗯，我想想。', '呃，是这样的。', '我想想啊。',
  '嗯，怎么说呢。', '我看看啊。', '嗯，是这样。', '我看一下。', '那个，是这样。'];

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

// 24 kHz, 16-bit mono: the words as loud as a reply, then a pause.
export function shape(pcm) {
  const input = Int16Array.from({ length: pcm.length >> 1 }, (_, index) => pcm.readInt16LE(index * 2));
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

export class Fillers {
  constructor({ speech, logger, synthesizer = synthesize, texts = FILLERS }) {
    Object.assign(this, { speech, logger, synthesizer, texts });
    this.voices = new Map(); // speaker => { clips, triedAt, last }
  }

  // One at a time, so that a reply never lacks a slot for them.
  async load(speaker) {
    const key = speaker || DEFAULT_SPEAKER;
    const voice = this.voices.get(key) ?? { clips: [], triedAt: -Infinity, last: null };
    this.voices.set(key, voice);
    if (voice.loading || voice.clips.length === this.texts.length || Date.now() - voice.triedAt < RETRY_MS) return;
    voice.loading = true;
    voice.triedAt = Date.now();
    try {
      for (const text of this.texts.filter((item) => !voice.clips.some((clip) => clip.text === item))) {
        const parts = [];
        for await (const chunk of this.synthesizer(text, { ...this.speech, speaker: key })) parts.push(chunk);
        const pcm = shape(Buffer.concat(parts));
        if (pcm.length) voice.clips.push({ text, pcm });
      }
    } catch (error) {
      this.logger.warn('meeting_fillers_failed', { error });
    } finally { voice.loading = false; }
  }

  // One in this voice, never the same twice in a row. Null while there is none:
  // it is made for the next time.
  pick(speaker) {
    void this.load(speaker);
    const voice = this.voices.get(speaker || DEFAULT_SPEAKER);
    const choice = voice.clips.filter((clip) => clip !== voice.last || voice.clips.length === 1);
    if (!choice.length) return null;
    voice.last = choice[Math.floor(Math.random() * choice.length)];
    return voice.last;
  }
}
