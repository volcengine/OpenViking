// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A Feishu/Lark meeting as a chat: what people say arrives as messages, and a
// message sent to it is spoken. The bot joins when the agent accepts an
// invitation (the lark Connector); this Connector finds the meetings the bot and
// the owner are both in and connects the audio, for as long as both are there.
//
// A meeting is two chats. `<meeting>:owner` is a direct chat, used while the
// owner is the only person there; `<meeting>:room` is a group whose lines name
// nobody, because a mixed recording cannot. Speech waits for no headcount: who
// is there is read in the background, and what may be said with others there is
// for the agent's rules (agent/connectors/lark-meeting.md) to decide.
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { eventMessage } from '../connectors/protocol.mjs';
import { safeError } from '../logger.mjs';
import { LarkClient } from '../lark.mjs';
import { FillerRecords, Fillers } from './fillers.mjs';
import { MeetingAudio } from './realtime.mjs';
import { MeetingVoice, notSent } from './voice.mjs';

const ID = 'lark-meeting';
const POLL_MS = 4_000;
const HEADCOUNT_MS = 10_000;
const ALONE_MS = 30_000; // how long everybody else must have been gone
const RECONNECT_MS = [500, 1_000, 2_000, 5_000, 10_000];
const SPEAK_WITHIN_MS = 20_000;
const MAX_SPOKEN = 120;

// Chinese characters count one each, and so do Latin words and numbers.
export const spokenLength = (text) => (text.match(/[A-Za-z0-9]+|[\p{L}\p{N}]/gu) ?? []).length;

export class Room {
  constructor(owner) {
    this.owner = owner;
    this.known = false;
    this.outsiders = false;
    this.companyAt = -Infinity;
  }

  // `participants` of the meeting API: status 2 is in the meeting; user_type 1
  // is a person, 2 a meeting room and up to 7 phones and the like. It has no
  // value for a bot, so any other is one.
  update(participants) {
    const here = participants.filter((item) => (item.status ?? 2) === 2)
      .filter((item) => item.user_type === undefined || (item.user_type >= 1 && item.user_type <= 7));
    this.known = here.length > 0;
    this.outsiders = here.some((item) => item.is_external);
    this.ownerOnly = here.length === 1 && (here[0].id ?? here[0].open_id ?? here[0].user_id) === this.owner && here[0].user_type !== 2;
    if (this.known && !this.ownerOnly) this.companyAt = Date.now();
  }

  // Speech carries no name: a request is the owner's when nobody else is, or
  // was a moment ago, there to make it.
  get private() { return this.known && this.ownerOnly && Date.now() - this.companyAt >= ALONE_MS; }
}

class Call {
  constructor(client, meeting) {
    this.client = client;
    this.meeting = meeting;
    this.missed = 0;
    this.room = new Room(client.owner);
    this.lastMessage = 0;
    this.stopping = new AbortController();
    this.voice = client.createVoice({
      speech: client.speech,
      fillers: client.fillers,
      logger: client.logger,
      play: (pcm) => this.audio?.play(pcm),
      clear: () => this.audio?.clear(),
      // Counted while they are still speaking; the message does not wait for it.
      onVoice: () => void this.count(),
      onText: (text) => this.heard(text),
    });
  }

  async count() {
    try {
      const { data } = await this.client.cli(['vc', 'meeting', 'get', '--meeting-id', this.meeting, '--with-participants'], 'meeting participants');
      this.room.update(data?.meeting?.participants ?? []);
    } catch (error) {
      this.room.known = false;
      this.client.logger.warn('meeting_participants_unreadable', { error: safeError(error) });
    }
  }

  async run() {
    const { signal } = this.stopping;
    const { logger } = this.client;
    await this.count();
    const headcount = setInterval(() => void this.count(), HEADCOUNT_MS);
    try {
      for (let failures = 0; !signal.aborted;) {
        const startedAt = Date.now();
        try {
          const { data } = await this.client.cli(['api', 'GET', '/open-apis/vc/v1/realtime/endpoint',
            '--params', JSON.stringify({ meeting_id: this.meeting })], 'meeting audio endpoint');
          const url = data?.websocket_url ?? data?.ws_url ?? data?.url;
          if (!url) throw new Error('the meeting audio endpoint has no address');
          if (signal.aborted) return;
          this.audio = this.client.createAudio({
            onAudio: (pcm) => this.voice.hear(pcm),
            onSpeakable: (speakable, why) => {
              logger.info('meeting_speakable', { speakable, why });
              this.voice.setSpeakable(speakable, why);
            },
          });
          await this.audio.connect(url);
          logger.info('meeting_audio_connected', { meeting: this.meeting });
          const { reason, replaced } = await this.audio.closed;
          logger.info('meeting_audio_closed', { meeting: this.meeting, reason });
          // Another program took this meeting over. Taking it back would only
          // make the two throw each other out for ever.
          if (replaced) return;
        } catch (error) {
          logger.warn('meeting_audio_failed', { meeting: this.meeting, error: safeError(error) });
        }
        failures = Date.now() - startedAt > 30_000 ? 0 : failures + 1;
        await sleep(RECONNECT_MS[Math.min(failures, RECONNECT_MS.length - 1)], undefined, { signal }).catch(() => {});
      }
    } finally {
      clearInterval(headcount);
      this.voice.close();
      this.audio?.close();
    }
  }

  stop() {
    this.stopping.abort();
    this.voice.close();
    this.audio?.close();
  }

  heard(text) {
    const alone = this.room.private;
    const chat = `${this.meeting}:${alone ? 'owner' : 'room'}`;
    // Unique and increasing, also across a restart of this process.
    this.lastMessage = Math.max(this.lastMessage + 1, Date.now());
    const id = `${chat}:${this.lastMessage}`;
    this.client.emit({
      id, kind: 'message.created', occurred_at: Date.now(), subject: { type: 'message', id },
      actor: alone ? { id: this.client.owner, type: 'user' }
        : { id: `${chat}:someone`, type: 'user', name: '会上某人（分不清是谁）' },
      // Speech is never a daemon command.
      content: { text: text.replace(/^[/\s]+/, '').slice(0, 4_000) },
      conversation: { id: chat, type: alone ? 'p2p' : 'group',
        external: !alone && (this.room.outsiders || !this.room.known) },
      message: { id, type: 'text' },
      reply_route: { action: 'message.reply', input: { message_id: id } },
      data: !alone && this.client.isCalled(text) ? { addressed: true } : {},
    });
  }

  say(text, voice, filler) { return this.voice.say(text, SPEAK_WITHIN_MS, voice, filler); }
}

export class LarkMeetingClient {
  constructor(config, registry, logger, { lark = new LarkClient(config, registry, logger),
    createVoice = (options) => new MeetingVoice(options), createAudio = (options) => new MeetingAudio(options),
    createFillers = (options) => new Fillers(options) } = {}) {
    Object.assign(this, { config, logger, lark, createVoice, createAudio });
    const { apiKey, speaker, aliases = [], hotwords = [] } = config.meetingVoice ?? {};
    const name = config.agentName ? [config.agentName] : [];
    this.names = [...name, ...aliases].map((item) => item.toLowerCase());
    this.speech = { apiKey, speaker, hotwords: [...name, ...hotwords] };
    this.fillers = createFillers({ speech: this.speech, logger, dir: path.join(config.dataDir, 'meeting-fillers'),
      records: config.openVikingConfigPath ? FillerRecords.fromConfigFile(config.openVikingConfigPath, { logger }) : null });
    this.calls = new Map();
    this.onLine = null;
  }

  async preflight() {
    const checked = await this.lark.preflight();
    if (!checked.owner) throw new Error('meeting voice needs the Lark owner; log the profile in as its user');
    this.owner = checked.owner.id;
    return { version: checked.version, owner: { id: this.owner, target: { chat_id: 'owner' } } };
  }

  cli(args, label) {
    return this.lark.runJson(['--profile', this.lark.profile, ...args, '--as', 'bot', '--format', 'json'], label, 20_000);
  }

  startSubscription(onLine) {
    this.onLine = onLine;
    // Ready before the first meeting, in the voice this start is configured with.
    void this.fillers.load(this.speech.speaker);
    this.polling ??= this.poll();
  }

  // Answers may still be spoken while the Core drains.
  async stopSubscription() { this.onLine = null; }

  async stop() {
    this.stopped = true;
    this.onLine = null;
    clearTimeout(this.timer);
    for (const call of this.calls.values()) call.stop();
    await Promise.all([...this.calls.values()].map((call) => call.done));
  }

  async poll() {
    try {
      const { data } = await this.cli(['vc', '+meeting-list-active', '--user-id', this.owner], 'active meetings');
      const shared = new Set((data?.meetings ?? []).map((item) => String(item.meeting_id ?? item.id ?? '')).filter(Boolean));
      this.failing = false;
      for (const meeting of this.stopped ? [] : shared) if (!this.calls.has(meeting)) this.attend(meeting);
      for (const [meeting, call] of this.calls) {
        call.missed = shared.has(meeting) ? 0 : call.missed + 1;
        // Over, or the owner or the bot has left.
        if (call.missed >= 2) {
          call.stop();
          this.calls.delete(meeting);
        }
      }
    } catch (error) {
      if (!this.failing) this.logger.warn('meetings_unreadable', { error: safeError(error) });
      this.failing = true;
    }
    if (!this.stopped) this.timer = setTimeout(() => void this.poll(), POLL_MS);
  }

  attend(meeting) {
    const call = new Call(this, meeting);
    this.calls.set(meeting, call);
    call.done = call.run().catch((error) => this.logger.error('meeting_call_failed', { error: safeError(error) }));
  }

  emit(event) {
    this.onLine?.(JSON.stringify(eventMessage(ID, event)));
  }

  // By its name, or a spelling speech recognition gives it.
  isCalled(text) {
    const said = text.toLowerCase();
    return this.names.some((name) => new RegExp(`(?<![a-z0-9])${name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}(?![a-z0-9])`).test(said));
  }

  async sendMessage({ chat_id: chat, content }) { return this.speak(chat, content); }

  async replyMessage({ message_id: message, content }) { return this.speak(message, content); }

  async speak(target, content) {
    const [, meeting, side] = /^([^:]+):(owner|room)(?::\d+)?$/.exec(target) ?? [];
    if (!meeting) throw notSent('this is not a meeting');
    const text = String(content?.text ?? '').trim();
    if (spokenLength(text) > MAX_SPOKEN) {
      throw notSent('it is too long to listen to. Say the conclusion in a sentence or two; details go to the owner with notify_owner, if they are needed at all');
    }
    const call = this.calls.get(meeting);
    if (!call) throw notSent('the meeting is over, or its audio is not connected');
    await call.say(text, content?.voice, { text: content?.filler, tone: content?.filler_tone });
    const chat = `${meeting}:${side}`;
    return { message_id: `${chat}:said:${Date.now()}`, chat_id: chat };
  }
}
