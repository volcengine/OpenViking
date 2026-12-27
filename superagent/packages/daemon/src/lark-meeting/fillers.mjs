// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Short openers, synthesized ahead of time, that are said at once while the
// first sentence of a reply is still being synthesized. The agent names the one
// that suits its reply; NEUTRAL ones, which any reply may follow, go before a
// reply that names none.
import { DEFAULT_SPEAKER, synthesize } from './speech.mjs';

const NEUTRAL = ['嗯，是这样。', '那个，是这样。'];
export const FILLERS = [...NEUTRAL, '嗯，我想想。', '嗯，怎么说呢。', '我看看啊。', 'OK，我看一下。',
  '好，没问题。', '行，明白了。', '哦，你说这个啊。', '啊，不好意思。'];
// What the agent calls one: without punctuation, which models do not copy exactly.
export const fillerName = (text) => text.replace(/[^\p{L}\p{N}]+/gu, '');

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
  constructor({ speech, logger, synthesizer = synthesize, texts = FILLERS, neutral = NEUTRAL }) {
    Object.assign(this, { speech, logger, synthesizer, texts, neutral });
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

  // The one named, in this voice; without a name a neutral one, not the same
  // twice in a row. Null while it is not made yet: it is there the next time.
  pick(speaker, name) {
    void this.load(speaker);
    const voice = this.voices.get(speaker || DEFAULT_SPEAKER);
    const fit = voice.clips.filter((clip) => (name ? fillerName(clip.text) === fillerName(name) : this.neutral.includes(clip.text)));
    const choice = fit.filter((clip) => clip !== voice.last || fit.length === 1);
    if (!choice.length) return null;
    voice.last = choice[Math.floor(Math.random() * choice.length)];
    return voice.last;
  }
}
