// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The ears and the mouth of one meeting, and no mind: what people say goes out
// as text once they pause, and what the agent sends is spoken word for word.
// Barge-in and the bot's own echo are settled here, where they cannot wait.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Recognizer, synthesize } from './speech.mjs';
import { overlap } from './text.mjs';

const ASSEMBLE_MS = 600; // a pause this long ends the message
const GAP_MS = 500; // speak only after this much quiet
const STUCK_MS = 4_000; // a sentence that never became final holds both no longer
const FRAME_MS = 40;
const FRAME_BYTES = FRAME_MS * 48;
const LATE_MS = 200;
const ECHO_TAIL_MS = 3_000;
const ECHO_RATIO = 0.75;
const BARGE_CHARS = 4; // "嗯" and "对" are listening noises
const CHARS_PER_SECOND = 5; // until the word times are there
const FILL_WITHIN_MS = 15_000; // later than this, nobody is waiting for the reply
const FILL_CHARS = 5; // a reply shorter than this goes without a filler
const HEARD_MS = 3_000; // cut off sooner than this, a reply counts as not said at all
const STOP = /^(停|别说了|不用说了|打住|等一下|等等|好了|stop)/i;

export const notSent = (message) => Object.assign(new Error(`Not said: ${message}`), { code: 'not_sent' });
const bare = (text) => text.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

// What the voice should read: no Markdown, links or emoji.
export function speakable(text) {
  return text.replace(/```[\s\S]*?```/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/https?:\/\/\S+/g, '链接')
    .replace(/[*_`#>|~]+/g, '').replace(/\p{Extended_Pictographic}/gu, '').trim();
}

// A dot is no boundary: "3.5" is likelier in speech than an ASCII full stop.
export function splitSentences(text) {
  return (text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*/g) ?? []).map((part) => part.trim()).filter((part) => bare(part));
}

// `sentence` as [heard, not heard] after `seconds` of it. `timed` is what
// synthesis told of its words; they are looked up in its text, which has the
// spaces and punctuation they lack.
export function splitAt(sentence, timed, seconds) {
  if (!timed.length) {
    const chars = [...sentence];
    const heard = Math.floor(seconds * CHARS_PER_SECOND);
    return [chars.slice(0, heard).join(''), chars.slice(heard).join('')];
  }
  const text = timed.map((part) => part.text).join('');
  let at = 0;
  for (const { word, endTime } of timed.flatMap((part) => part.words)) {
    if (endTime > seconds) break;
    const found = text.indexOf(word, at);
    if (found >= 0) at = found + word.length;
  }
  return [text.slice(0, at), text.slice(at)];
}

// Reads ahead of whoever consumes it, so synthesis never waits for playback.
function eager(source) {
  const chunks = [];
  let ended = false;
  let failure = null;
  let wake = () => {};
  void (async () => {
    try {
      for await (const chunk of source) { chunks.push(chunk); wake(); }
    } catch (error) { failure = error; }
    ended = true;
    wake();
  })();
  return (async function* read() {
    while (true) {
      if (chunks.length) yield chunks.shift();
      else if (failure) throw failure;
      else if (ended) return;
      else await new Promise((resolve) => { wake = resolve; });
    }
  }());
}

// Frames of one length, the last one padded with silence.
async function* frames(pieces) {
  let buffer = Buffer.alloc(0);
  for await (const pcm of pieces) {
    buffer = Buffer.concat([buffer, pcm]);
    for (; buffer.length >= FRAME_BYTES; buffer = buffer.subarray(FRAME_BYTES)) yield buffer.subarray(0, FRAME_BYTES);
  }
  if (buffer.length) yield Buffer.concat([buffer, Buffer.alloc(FRAME_BYTES - buffer.length)]);
}

export class MeetingVoice {
  // play(pcm) and clear() reach the meeting; onText(text) gets each message
  // people said, onVoice() the first sound of one.
  constructor({ speech, play, clear, onText, onVoice = () => {}, logger, fillers = null,
    recognizer = (options) => new Recognizer(options), synthesizer = synthesize }) {
    Object.assign(this, { speech, play, clear, onText, onVoice, logger, synthesizer, fillers });
    this.recognizer = recognizer({ ...speech, logger, onText: (kind, text) => this.onSpeech(kind, text) });
    this.sessions = new Map(); // speaker => what it has said here, for synthesis to go on from
    this.odd = Buffer.alloc(0);
    this.lines = [];
    this.messages = 0; // handed to the agent so far
    this.partial = false; // somebody is in mid-sentence
    this.lastVoice = -Infinity;
    this.speaking = null; // what is being said: { control, audible, sentences, timed, index, frames, total }
    this.said = [];
    this.saidAt = -Infinity;
    this.cut = ''; // where our speech broke off, for the next message
    this.speakable = false;
    this.why = 'the meeting audio is not connected';
    this.tail = Promise.resolve();
  }

  // 24 kHz in, 16 kHz to the recognizer: every three samples become two.
  hear(pcm) {
    const input = this.odd.length ? Buffer.concat([this.odd, pcm]) : pcm;
    const groups = Math.floor(input.length / 6);
    const output = Buffer.alloc(groups * 4);
    for (let i = 0; i < groups; i += 1) {
      output.writeInt16LE(input.readInt16LE(i * 6), i * 4);
      output.writeInt16LE((input.readInt16LE(i * 6 + 2) + input.readInt16LE(i * 6 + 4)) >> 1, i * 4 + 2);
    }
    this.odd = Buffer.from(input.subarray(groups * 6));
    if (groups) this.recognizer.feed(output);
  }

  setSpeakable(speakable, why = '') {
    this.speakable = speakable;
    this.why = why === 'no_permission'
      ? 'the meeting does not let agents speak; its host can allow it under Security' : why || 'the meeting takes no audio now';
    if (!speakable) this.interrupt();
  }

  get talking() { return Boolean(this.speaking?.audible && !this.speaking.control.signal.aborted); }

  // Our own words, back through somebody's loudspeaker.
  isEcho(text) {
    if (!this.talking && Date.now() > this.saidAt + ECHO_TAIL_MS) return false;
    const heard = bare(text);
    const said = bare(this.said.join(''));
    return heard.length >= 2 && (said.includes(heard) || overlap(heard, said) / heard.length >= ECHO_RATIO);
  }

  onSpeech(kind, text) {
    if (!text || this.isEcho(text)) return;
    this.lastVoice = Date.now();
    const barging = bare(text).length >= BARGE_CHARS || STOP.test(text);
    if (kind === 'partial') {
      if (!this.partial) this.onVoice();
      this.partial = true;
      if (barging) this.interrupt();
    } else {
      this.partial = false;
      if (this.talking && !barging) return;
      this.interrupt();
      this.lines.push(text);
    }
    if (this.lines.length) this.assemble();
  }

  assemble() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const text = [...this.lines, ...(this.cut ? [this.cut] : [])].join('\n');
      this.lines = [];
      this.cut = '';
      this.messages += 1;
      this.onText(text);
    }, this.partial ? STUCK_MS : ASSEMBLE_MS);
  }

  interrupt() {
    if (!this.talking) return;
    this.speaking.control.abort();
    this.markCut();
    this.clear();
  }

  // Frames go out in real time, so those sent are what people heard.
  markCut() {
    const { sentences, timed, index, frames: sent, total } = this.speaking;
    const [head, tail] = splitAt(sentences[index], timed[index], (sent * FRAME_MS) / 1_000);
    const heard = sentences.slice(0, index).join('') + head;
    const rest = tail + sentences.slice(index + 1).join('');
    if (!bare(rest)) return; // only the silence at the end is missing
    this.cut = total * FRAME_MS < HEARD_MS ? `（你刚才的话刚开口就被打断了，当作完全没说：“${sentences.join('')}”）`
      : `（你刚才的话被打断了。大家听到的是“${heard.trim()}”，没念出来的是“${rest.trim()}”）`;
  }

  // Resolves once the text is audible; rejects when nobody got to hear it.
  // `speaker` is a voice for this text alone, `filler` its opener: { text, tone }.
  say(text, withinMs, speaker = this.speech.speaker, filler = undefined) {
    const audible = Promise.withResolvers();
    const turn = { expired: false, messages: this.messages };
    const timer = setTimeout(() => {
      turn.expired = true;
      turn.synthesis?.abort();
      audible.reject(notSent('there was no gap to say it in'));
    }, withinMs);
    const started = () => { clearTimeout(timer); audible.resolve(); };
    this.tail = this.tail.then(() => this.speak(text, turn, started, speaker, filler)).catch((error) => {
      if (error.name !== 'AbortError') this.logger.warn('meeting_speech_failed', { error });
      audible.reject(error.code === 'not_sent' ? error : notSent(`speech failed (${error.message})`));
    }).finally(() => clearTimeout(timer));
    return audible.promise;
  }

  // Waits for a gap; false when the wait took too long.
  async gap(turn) {
    while (Date.now() - this.lastVoice < (this.partial ? STUCK_MS : GAP_MS)) {
      if (turn.expired) return false;
      await sleep(50);
    }
    if (this.closed || !this.speakable) throw notSent(this.why);
    return !turn.expired;
  }

  // Something to say while the reply is synthesized, for those waiting for it.
  // None once they have said more than the reply answers: right after those
  // words it would sound like an answer to them, before any thought.
  filler(text, speaker, opener, turn) {
    if (this.partial || this.lines.length || this.messages !== turn.messages) return null;
    if (!this.fillers || bare(text).length < FILL_CHARS || Date.now() - this.lastVoice > FILL_WITHIN_MS) return null;
    return this.fillers.pick(speaker, opener?.text, opener?.tone);
  }

  // One sentence. A synthesis session can break on the server and then refuses
  // everything: forget it, and say the sentence without one.
  async* synthesis(sentence, options) {
    let heard = false;
    try {
      for await (const pcm of this.synthesizer(sentence, options)) { heard = true; yield pcm; }
    } catch (error) {
      if (this.sessions.get(options.speaker) === options.session) this.sessions.delete(options.speaker);
      if (heard || options.signal.aborted) throw error;
      this.logger.warn('meeting_speech_retried', { error });
      yield* this.synthesizer(sentence, { ...options, session: undefined });
    }
  }

  async speak(text, turn, started, speaker, opener) {
    const sentences = splitSentences(speakable(text));
    if (!sentences.length) throw notSent('there is nothing to read out in it');
    if (!await this.gap(turn)) return;
    const control = new AbortController();
    const { signal } = control;
    turn.synthesis = control;
    const timed = sentences.map(() => []);
    this.speaking = { control, audible: false, sentences, timed, index: 0, frames: 0, total: 0 };
    if (!this.sessions.has(speaker)) this.sessions.set(speaker, randomUUID());
    const session = this.sessions.get(speaker);
    const clips = [];
    const clip = (index) => {
      if (index < sentences.length) clips[index] ??= eager(this.synthesis(sentences[index], {
        ...this.speech, speaker, session, signal, onWords: (parts) => { timed[index] = parts; },
      }));
      return clips[index];
    };
    let due = 0;
    // Real time only: the meeting refuses a burst to catch up.
    const send = async (frame) => {
      const now = Date.now();
      if (now - due > LATE_MS) due = now;
      else if (due > now) await sleep(due - now);
      if (signal.aborted) return false;
      this.play(frame);
      due += FRAME_MS;
      return true;
    };
    let begun = false;
    try {
      clip(0);
      const filler = this.filler(text, speaker, opener, turn);
      if (filler) {
        // Not counted in `total`: when they are cut off here, the reply was not said.
        this.said = [filler.text];
        this.speaking.audible = true;
        for await (const frame of frames([filler.pcm])) if (!await send(frame)) return started();
      }
      for (let index = 0; index < sentences.length; index += 1) {
        const pieces = clip(index);
        clip(index + 1);
        let fresh = true;
        for await (const frame of frames(pieces)) {
          if (!begun) {
            // Somebody may have started to talk while this was synthesized.
            if (!await this.gap(turn)) return;
            if (signal.aborted) return started();
            begun = true;
            if (!filler) this.said = [];
            this.speaking.audible = true;
            started();
          }
          if (fresh) {
            this.said.push(sentences[index]);
            Object.assign(this.speaking, { index, frames: 0 });
          }
          fresh = false;
          if (!await send(frame)) return;
          this.speaking.frames += 1;
          this.speaking.total += 1;
        }
      }
      if (!begun) throw notSent('speech synthesis returned no audio');
    } catch (error) {
      if (signal.aborted && this.speaking.audible) return started();
      if (begun) this.markCut();
      throw error;
    } finally {
      control.abort();
      if (this.speaking.audible) this.saidAt = Date.now();
      this.speaking = null;
    }
  }

  close() {
    this.closed = true;
    this.why = 'the meeting is over';
    this.interrupt();
    clearTimeout(this.timer);
    this.recognizer.close();
  }
}
