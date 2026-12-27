// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Short openers, synthesized ahead of time, that are said at once while the
// first sentence of a reply is still being synthesized. They promise nothing
// and agree to nothing, because any reply may follow.
import { DEFAULT_SPEAKER, synthesize } from './speech.mjs';

export const FILLERS = ['嗯，我看看啊。', 'OK，我看一下。', '嗯，我想想。', '呃，是这样的。', '这个嘛，我想想。',
  '嗯，怎么说呢。', '我看看啊。', '嗯，是这样。', '呃，这个嘛。', '哦，这个啊。'];

const RETRY_MS = 60_000;
const LOUD = 300; // of 32768: quieter than this is silence
const LEAD = 24 * 20; // samples of silence kept before and after
const TAIL = 24 * 120;

// 24 kHz, 16-bit mono without the silence around the words.
export function trimSilence(pcm) {
  const count = pcm.length >> 1;
  const loud = (index) => Math.abs(pcm.readInt16LE(index * 2)) >= LOUD;
  let start = 0;
  while (start < count && !loud(start)) start += 1;
  let end = count;
  while (end > start && !loud(end - 1)) end -= 1;
  if (start === end) return Buffer.alloc(0);
  return Buffer.from(pcm.subarray(Math.max(0, start - LEAD) * 2, Math.min(count, end + TAIL) * 2));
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
        const pcm = trimSilence(Buffer.concat(parts));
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
