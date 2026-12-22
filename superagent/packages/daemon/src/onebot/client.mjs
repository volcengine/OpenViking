// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { setTimeout as delay } from 'node:timers/promises';
import { OneBotError, OneBotSocket, ONEBOT_MEDIA_MS, ONEBOT_VERSION } from './api.mjs';
import { OneBotState } from './state.mjs';
import { PolicyFile, admitted, classify } from './policy.mjs';
import {
  chatOf, cleanName, eventTime, groupChat, historyMessage, MAX_FILES, messageFiles, messageId, namedUsers, noticeEvents,
  normalizeMessage, parseChat, parseMessageId, parseNotice, privateChat,
} from './events.mjs';
import { outboundSegments, plainText } from './format.mjs';
import { fetchMedia, fileSegment, readForward, readUpload, reasonOf } from './media.mjs';
import { sanitizeMemberName } from '../roster.mjs';

const CONNECT_MS = 10_000;
const NAME_LOOKUP_MS = 2_000;
const NAME_LOOKUPS = 5;
const NAME_LOOKUPS_AT_ONCE = 5;
const NAME_RETRY_MS = 10 * 60_000;
const MENTION_CANDIDATES = 10;
const FAILED_NAMES = 1000;
// chat.list asks the implementation for the account's groups at most once a
// minute, and keeps no more of them than any QQ account can be in.
const GROUP_LIST_MS = 60_000;
const GROUP_LIST = 5000;
// The friend list and each group's member list are kept as long, and as
// bounded: more friends than QQ allows, more members than a QQ group holds.
const FRIEND_LIST = 10_000;
const MEMBER_LIST = 5000;
const MEMBER_LISTS = 20;
// A private send waits this long at most for the friend list, so an
// implementation that never answers it costs a send no more than that.
const FRIEND_LOOKUP_MS = 5_000;
const MEMBER_CURSOR = /^(?:0|[1-9]\d{0,5})$/;
// A history cursor names the oldest message of the page before: its id, its
// time in seconds, and, where the implementation numbers history by its own
// sequence (LLOneBot's message_seq), that too.
const HISTORY_CURSOR = /^(-?\d{1,16}):(\d{1,16})(?::(-?\d{1,16}))?$/;
// The model names reactions as Lark does; QQ wants a face id. Every id below
// is in the QQ face table NapCat and LLOneBot ship (face_config.json): a
// system face by QSid, or an emoji by its code point (QCid). DONE and
// THINKING have no face there and are refused with this list. Any face is
// also `face_<id>`, the id an inbound [face id=…] shows.
const EMOJI = Object.freeze({ OK: '124', THUMBSUP: '76', LGTM: '76', THANKS: '128591', OnIt: '128064', SMILE: '14',
  HEART: '66', CLAP: '99', MUSCLE: '128170', FIRE: '128293', PARTY: '127881', SOB: '128557' });
const FACE = /^face_([1-9]\d{0,5}|0)$/;
const FACE_ID = /^(?:[1-9]\d{0,5}|0)$/;

const qqNumber = (value) => parseChat(privateChat(value))?.id ?? null;

function historyCursor({ raw, mid, at }) {
  const seq = /^-?\d{1,16}$/.test(String(raw.message_seq ?? '')) ? String(Number(raw.message_seq)) : null;
  return `${mid}:${Math.floor(at / 1000)}${seq && seq !== mid ? `:${seq}` : ''}`;
}

// Same spelling either way: "Alice Smith", "alice_smith".
const nameKey = (name) => String(name ?? '').toLocaleLowerCase().replace(/[\s_]+/g, ' ').trim();
const sameAttachment = (file) => (item) => item.id === file.id && item.kind === file.kind && Boolean(item.sticker) === Boolean(file.sticker);
// A getMedia notice lists this many failures at most.
const NOTICE_LINES = 2 * MAX_FILES;

function within(ms, promise, message) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

// Settles as `promise` does, or rejects with `error()` once `signal` aborts.
function unless(signal, promise, error) {
  if (signal.aborted) return Promise.reject(error());
  let aborted;
  const cancelled = new Promise((_, reject) => { aborted = () => reject(error()); });
  signal.addEventListener('abort', aborted, { once: true });
  return Promise.race([promise, cancelled]).finally(() => signal.removeEventListener('abort', aborted));
}

// A QQ account over OneBot v11. The socket opens at preflight and stays open
// until stop: actions need it before the subscription starts and after it is
// paused. Lines are queued as they arrive, whether or not the subscription
// runs, and reach the Core at once while it runs. Which lines wake the agent
// is the Core's call.
export class OneBotClient {
  constructor(config, _registry, logger, { WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch, paceMs = 1200,
    now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.config = config;
    this.logger = logger;
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.paceMs = paceMs;
    // Monotonic, for the group list's lifetime.
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.state = new OneBotState(config.dataDir);
    this.policyFile = new PolicyFile(config.dataDir, logger);
    this.running = false;
    this.stopping = false;
    this.sendTail = Promise.resolve();
    this.chatTails = new Map();
    this.writing = Promise.resolve();
    this.inbound = Promise.resolve();
    this.nextSendAt = new Map();
    this.actions = new AbortController();
    this.failedNames = new Map();
    this.lookingUp = 0;
    this.groupList = null;
    this.friendList = null;
    this.memberLists = new Map();
  }

  policy() { return this.policyFile.current(); }

  async preflight() {
    this.account = this.state.account();
    if (!this.account) throw new Error('OneBot is not connected; run ovsa login onebot <instance> first');
    // An invalid policy file is an error here, naming the file; later edits
    // that do not parse keep the last good policy.
    this.policy();
    this.connection = new AbortController();
    this.socket = new OneBotSocket({ url: this.account.url, token: this.account.token, WebSocketImpl: this.WebSocketImpl,
      logger: this.logger, callTimeoutMs: this.config.sendTimeoutMs ?? 30_000 });
    let ready;
    const opened = new Promise((resolve) => { ready = resolve; });
    // Every connection, a reconnect too, is checked before anything goes through it.
    const run = this.socket.run((raw) => this.receive(raw), this.connection.signal, { onReady: (reopen) => {
      this.identity = this.verify(reopen);
      ready();
    } });
    // Plain disconnects reconnect inside the socket; what ends it (a rejected
    // token) fails a running worker.
    this.socketDone = run.catch((error) => this.fail(error));
    try {
      await within(CONNECT_MS, Promise.race([opened, run]),
        'Could not connect to the OneBot WebSocket server; check its address, that it is running and the access token');
      const unverified = await this.identity;
      if (unverified) throw unverified;
      this.state.prune(Date.now() - this.config.retentionMs);
      return { version: ONEBOT_VERSION, self: { id: this.account.selfId },
        owner: { id: this.account.ownerId, target: { chat_id: privateChat(this.account.ownerId) } } };
    } catch (error) {
      this.connection.abort();
      await this.socketDone;
      throw error;
    }
  }

  // Ends the socket for good: a running worker fails, a stopped one fails its next start.
  fail(error) {
    this.socketFailure ??= error;
    if (this.running && !this.stopping) {
      this.running = false;
      this.onUnexpectedExit({ code: 1, signal: null, stderr: error.message });
    }
    return error;
  }

  // Asks a new connection who is logged in: the server at the stored address
  // may come back as another QQ account, whose sends and history must not
  // pass for this one's. Asked once per connection: resolves null once it is
  // this account, else why not. A connection that does not answer within
  // CONNECT_MS is closed, and the socket opens a new one, asked again.
  verify(reopen) {
    const timeout = new AbortController();
    const timer = this.setTimer(() => timeout.abort(), CONNECT_MS);
    return this.socket.call('get_login_info', {}, timeout.signal).then((info) => {
      if (String(info?.user_id ?? '') === this.account.selfId) return null;
      this.connection.abort();
      return this.fail(new Error('OneBot account changed; authorize again'));
    }, (error) => {
      reopen();
      return error;
    }).finally(() => this.clearTimer(timer));
  }

  // Waits for the check of the current connection, or of the next one if it
  // is reopened meanwhile, until `signal` gives up or the client stops; an
  // action given up on here was not sent.
  async verified(action, signal) {
    const cancel = signal ? AbortSignal.any([signal, this.actions.signal]) : this.actions.signal;
    for (;;) {
      const seen = this.identity;
      const unverified = await unless(cancel, seen, () => new OneBotError(`OneBot ${action} was cancelled before it was sent`));
      if (this.socketFailure) throw this.socketFailure;
      if (seen !== this.identity) continue;
      if (!unverified) return;
      throw new OneBotError(`OneBot could not confirm the logged-in account; ${action} was not sent`);
    }
  }

  // Every action goes through here, so none reaches an unchecked connection.
  async call(action, params, signal) {
    await this.verified(action, signal);
    return this.socket.call(action, params, signal);
  }

  get subscriptionRunning() { return this.running; }

  startSubscription(onLine, onUnexpectedExit) {
    if (this.running) throw new Error('OneBot receiver is already started');
    if (this.socketFailure) throw this.socketFailure;
    this.running = true;
    this.stopping = false;
    this.onLine = onLine;
    this.onUnexpectedExit = onUnexpectedExit;
    // Lines queued before a restart or while paused.
    this.deliver();
  }

  // Frames arrive in order, and their messages are queued in that order,
  // none before the account of the connection it came on is checked, and
  // none from a connection whose check failed. A message's names are looked
  // up as it arrives, beside those of the messages before it, so a slow
  // lookup holds the next messages back by its own budget at most.
  receive(raw) {
    const notice = raw.post_type === 'notice';
    if (!notice && raw.post_type !== 'message' && raw.post_type !== 'message_sent') return;
    const named = this.identity.then((unverified) => (unverified || this.socketFailure ? null : notice ? new Map() : this.names(raw)));
    named.catch(() => {});
    this.inbound = this.inbound.then(async () => {
      const names = await named;
      if (names) await (notice ? this.acceptNotice(raw) : this.accept(raw, names));
    }).catch(() => this.logger.warn('onebot_message_rejected'));
  }

  // A recall of a message this connector has a route for, and a reaction to
  // the agent's newest message, in a connected group: as on Lark, a nod at
  // something it said long ago is not worth a turn. What the account itself
  // did is not shown: the agent knows its own retractions and reactions.
  acceptNotice(raw) {
    const account = this.account;
    const notice = parseNotice(raw, account.selfId);
    if (!notice || notice.at < account.activatedAt || notice.actor === account.selfId) return;
    if (!admitted(this.policy(), account, notice.chat)) return;
    const target = messageId(notice.chat, notice.mid);
    if (notice.type === 'recall' ? !this.state.route(target) : this.state.lastSent(notice.chat) !== notice.mid) return;
    const name = this.state.people(notice.chat).find((person) => person.id === notice.actor)?.name || null;
    for (const envelope of noticeEvents(notice, { account, instance: this.config.instance ?? 'onebot', name })) {
      this.state.enqueue({ chat: notice.chat, envelope });
    }
    if (this.running) this.deliver();
  }

  async accept(raw, names) {
    if (typeof raw.message === 'string' && !this.stringFormat) {
      this.stringFormat = true;
      this.logger.warn('onebot_string_format', { hint: 'set the OneBot message format (messagePostFormat) to array' });
    }
    const account = this.account;
    const chat = chatOf(raw, account.selfId);
    // Chats that are not connected are dropped before anything is looked up or stored.
    if (!chat || !admitted(this.policy(), account, chat)) return;
    const line = normalizeMessage(raw, { account, instance: this.config.instance ?? 'onebot', names });
    if (!line) return;
    // The echo of a send can arrive before the send's own answer: let the
    // send on the socket settle, and its id be recorded, before deciding
    // whether it is the agent's. Sends still queued cannot have an echo yet.
    if (line.self) await this.writing;
    const cls = classify({ kind: parseChat(chat).kind, self: line.self, own: line.self && this.state.isSent(chat, line.mid),
      fromOwner: line.userId === account.ownerId, text: line.bareText }, this.policy());
    if (cls === 'drop') return;
    this.state.recordRoute(line.id, { chat, mid: line.mid, files: line.files });
    for (const [user, name] of line.people) this.state.rememberPerson(chat, user, name);
    // A friend without a display name has written all the same, and target()
    // knows that from this table; the empty name is shown nowhere. In a group
    // a known entry would stop the person's card from being looked up.
    if (parseChat(chat).kind === 'private' && !line.self && !line.people.some(([user]) => user === line.userId)) {
      this.state.rememberPerson(chat, line.userId, '');
    }
    const envelope = cls === 'context' ? { ...line.envelope, data: { ...line.envelope.data, context_only: true } } : line.envelope;
    this.state.enqueue({ chat, envelope });
    if (this.running) this.deliver();
  }

  // Hands every queued line to the Core, in arrival order. A line queued in a
  // chat the policy has since disconnected is dropped.
  deliver() {
    const policy = this.policy();
    for (const { seq, chat, envelope } of this.state.pending()) {
      if (admitted(policy, this.account, chat)) this.onLine(JSON.stringify(envelope));
      this.state.delivered(seq);
    }
  }

  // Display names for the line's @mentions: someone already shown in this
  // chat, else their group card, for a few people per line within a short
  // budget, since every line waits for this, and while no more than a few
  // lookups are under way, so a burst of new names cannot pile them up. An
  // id without a name stays an id.
  async names(raw) {
    const names = new Map();
    const chat = chatOf(raw, this.account.selfId);
    if (!chat || !admitted(this.policy(), this.account, chat)) return names;
    const ids = [...namedUsers(raw)].filter((id) => id !== this.account.selfId);
    if (!ids.length) return names;
    const { kind, id: group } = parseChat(chat);
    const known = new Map(this.state.people(chat).map((person) => [person.id, person.name]));
    const budget = new AbortController();
    const timer = this.setTimer(() => budget.abort(), NAME_LOOKUP_MS);
    let lookups = 0;
    for (const id of ids) {
      if (known.has(id)) { names.set(id, known.get(id)); continue; }
      const key = `${chat}:${id}`;
      if (kind !== 'group' || (this.failedNames.get(key) ?? 0) > Date.now() || budget.signal.aborted || lookups >= NAME_LOOKUPS
        || this.lookingUp >= NAME_LOOKUPS_AT_ONCE) continue;
      lookups += 1;
      this.lookingUp += 1;
      try {
        const member = await this.call('get_group_member_info', { group_id: Number(group), user_id: Number(id) }, budget.signal);
        const name = cleanName(member?.card) ?? cleanName(member?.nickname);
        if (!name) throw new Error('no name');
        names.set(id, name);
      } catch {
        // Entries go in time order: the expired ones, and the oldest when
        // the map is full, are at the front.
        const now = Date.now();
        this.failedNames.delete(key);
        for (const [entry, until] of this.failedNames) {
          if (until > now && this.failedNames.size < FAILED_NAMES) break;
          this.failedNames.delete(entry);
        }
        this.failedNames.set(key, now + NAME_RETRY_MS);
      } finally { this.lookingUp -= 1; }
    }
    this.clearTimer(timer);
    return names;
  }

  actionSignal() {
    return AbortSignal.any([this.actions.signal, AbortSignal.timeout(Math.max(1, (this.config.sendTimeoutMs ?? 30_000) - 500))]);
  }

  // Outbound reaches connected chats only: a group that is not "off", the
  // owner, and under "private": "friends" a friend of the account: someone
  // the kept friend list names, else one read now, since they may have become
  // a friend after it was kept. Where the friend list cannot be read, a friend
  // is someone who has written to the account in a friend chat (accept). A
  // send to anyone else would open a temporary session, which this connector
  // never does.
  async target(chat, signal = this.actionSignal()) {
    const parsed = this.connected(chat);
    if (parsed.kind === 'group' || parsed.id === this.account.ownerId) return parsed;
    let friends = null;
    try {
      friends = await this.friends(AbortSignal.any([signal, AbortSignal.timeout(FRIEND_LOOKUP_MS)]), parsed.id);
    } catch { /* the fallback below */ }
    if (friends ? friends.some((friend) => friend.id === parsed.id) : this.state.people(chat).some((person) => person.id === parsed.id)) {
      return parsed;
    }
    throw new Error(friends
      ? `OneBot is not connected to ${chat}: QQ ${parsed.id} is not a friend of this account, and QQ would reach a non-friend only through a temporary session, which this connector never opens`
      : `OneBot is not connected to ${chat}: the friend list could not be read, and QQ ${parsed.id} has not written to this account`);
  }

  // The policy's half of target(), checked again as a send leaves the queue.
  connected(chat) {
    const parsed = parseChat(chat);
    if (!parsed) throw new Error('OneBot chat_id must be group:<id> or private:<id>');
    if (!admitted(this.policy(), this.account, chat)) throw new Error(`OneBot is not connected to ${chat}`);
    return parsed;
  }

  async message(id) {
    const parsed = parseMessageId(id);
    if (!parsed) throw new Error('Not a OneBot message id');
    await this.target(parsed.chat);
    return parsed;
  }

  async sendMessage({ chat_id: chat, content }) {
    return this.post(chat, null, content);
  }

  // A reply quotes its target. QQ has no threads.
  // Nothing is awaited before post() joins the chat's queue, so a reply keeps
  // its place before a later send; post() checks the reach in that queue.
  async replyMessage({ message_id: id, content }) {
    const parsed = parseMessageId(id);
    if (!parsed) throw new Error('Not a OneBot message id');
    return this.post(parsed.chat, parsed.mid, content);
  }

  // Sends go out one at a time, and each chat's in its order. A chat's pace
  // is waited out before its send joins the queue, so it holds back only
  // that chat's next send.
  post(chat, quoted, content) {
    const signal = this.actionSignal();
    const action = (this.chatTails.get(chat) ?? Promise.resolve()).then(async () => {
      signal.throwIfAborted();
      // The chat and its mentions are confirmed in the chat's own order,
      // before its pace, so a lookup holds back neither the pace nor another
      // chat's send.
      const { kind, id: peer } = await this.target(chat, signal);
      const mentions = await this.mentionsFor(kind, peer, chat, content, signal);
      const due = this.nextSendAt.get(chat) ?? 0;
      if (due > Date.now()) await delay(due - Date.now(), undefined, { signal });
      const turn = this.sendTail.then(async () => {
        signal.throwIfAborted();
        const { kind, id } = this.connected(chat);
        const message = this.segments(kind, quoted, content, mentions);
        // What a self line waits for (accept): this send, until its id is recorded.
        let settled;
        this.writing = new Promise((resolve) => { settled = resolve; });
        try {
          let sent;
          try {
            sent = await this.call(kind === 'group' ? 'send_group_msg' : 'send_private_msg',
              { [kind === 'group' ? 'group_id' : 'user_id']: Number(id), message }, signal);
          } finally { this.nextSendAt.set(chat, Date.now() + this.paceMs); }
          const raw = sent?.message_id;
          const result = typeof raw === 'number' || typeof raw === 'string' ? messageId(chat, String(raw)) : null;
          const mid = parseMessageId(result)?.mid;
          if (!mid) throw new Error('OneBot send returned no message id; delivery is uncertain');
          this.state.recordSent(chat, mid);
          // A send has no attachments to download, whatever an older
          // message with the same id had.
          this.state.recordRoute(result, { chat, mid, files: [] });
          return { message_id: result, chat_id: chat };
        } finally { settled(); }
      });
      this.sendTail = turn.catch(() => {});
      return turn;
    });
    const tail = action.catch(() => {});
    this.chatTails.set(chat, tail);
    tail.then(() => { if (this.chatTails.get(chat) === tail) this.chatTails.delete(chat); });
    return action;
  }

  segments(kind, quoted, content, mentions) {
    const reply = quoted ? [{ type: 'reply', data: { id: quoted } }] : [];
    if (content.type === 'markdown') {
      return [...reply, ...outboundSegments(plainText(content.text ?? ''), kind === 'group' ? mentions : [])];
    }
    if (content.type === 'file') {
      // QQ shows a file as a message of its own, without a quote.
      const segment = fileSegment(readUpload(content));
      return segment.type === 'image' ? [...reply, segment] : [segment];
    }
    throw new Error(`OneBot does not support ${content.type} messages`);
  }

  // The people a group message @s. A name must be someone this connector has
  // shown the model in that chat, exactly one of them, as stored or as the
  // model saw it in `from=` (sanitizeMemberName). A QQ number must be a member
  // of the group, as the implementation answers now; their card names them
  // for inline placement. NapCat drops an @ in a private chat, so there the
  // name stays text and nothing is looked up.
  async mentionsFor(kind, group, chat, content, signal) {
    const mentions = content.type === 'markdown' ? content.mentions ?? [] : [];
    if (kind !== 'group' || !mentions.length) return [];
    const known = this.state.people(chat);
    return Promise.all(mentions.map(async (mention) => {
      if (mention.id) return this.member(group, String(mention.id), signal);
      const key = nameKey(mention.name);
      const matches = known.filter((person) => nameKey(person.name) === key || nameKey(sanitizeMemberName(person.name)) === key);
      if (matches.length === 1) return matches[0];
      if (!matches.length) {
        throw new Error(`mention "${mention.name}" is not someone seen in this chat; use mention_user_ids with their QQ number from user_id=`);
      }
      const candidates = matches.slice(0, MENTION_CANDIDATES)
        .map((person) => `${sanitizeMemberName(person.name) ?? 'unknown'} (user_id=${person.id})`).join(', ');
      throw new Error(`mention "${mention.name}" is ambiguous in this chat: ${candidates}${matches.length > MENTION_CANDIDATES ? ', …' : ''}; use mention_user_ids with the intended QQ number`);
    }));
  }

  // A QQ number to @ in a group, confirmed a member of it. Only Lagrange's
  // refusal (retcode -1) means not a member: NapCat and LLOneBot refuse every
  // failure alike (1200), so a refusal there, or an answer about someone
  // else, is only not confirmed. Either way nothing is sent.
  async member(group, id, signal) {
    let member;
    try {
      member = await this.call('get_group_member_info', { group_id: Number(group), user_id: Number(id) }, signal);
    } catch (error) {
      if (error instanceof OneBotError && error.retcode === -1) throw new Error(`QQ ${id} is not a member of group ${group}; nothing was sent`);
      if (error instanceof OneBotError && error.retcode !== null && !error.unsupported) {
        throw new Error(`OneBot did not confirm that QQ ${id} is a member of group ${group} (retcode ${error.retcode}); nothing was sent`);
      }
      throw new Error(`OneBot could not confirm that QQ ${id} is a member of group ${group}; nothing was sent`);
    }
    if (!member || typeof member !== 'object' || (member.user_id != null && String(member.user_id) !== id)) {
      throw new Error(`OneBot did not confirm that QQ ${id} is a member of group ${group}; nothing was sent`);
    }
    return { id, name: cleanName(member.card) ?? cleanName(member.nickname) };
  }

  // Group messages only: LLOneBot refuses any other, and QQ shows reactions
  // in groups alone.
  async reactMessage({ message_id: id, emoji_type: type }) {
    const { chat, mid } = await this.message(id);
    if (parseChat(chat).kind !== 'group') throw new Error('QQ reactions work on group messages only');
    const emoji = Object.hasOwn(EMOJI, type) ? EMOJI[type] : FACE.exec(String(type ?? ''))?.[1] ?? null;
    if (!emoji) {
      throw new Error(`OneBot has no reaction for ${type}; use one of ${Object.keys(EMOJI).join(', ')}, or face_<id> with the id of a QQ face`);
    }
    await this.reaction(mid, emoji, true);
    return { message_id: id, reaction_id: emoji };
  }

  // Removes a temporary reaction (OnIt) once the answer is out: any face id
  // reactMessage could have set.
  async deleteReaction({ message_id: id, reaction_id: emoji }) {
    const { mid } = await this.message(id);
    if (typeof emoji !== 'string' || !FACE_ID.test(emoji)) throw new Error('Not a OneBot reaction');
    await this.reaction(mid, emoji, false);
    return { deleted: true };
  }

  // set_msg_emoji_like is NapCat's and LLOneBot's; Lagrange has none.
  async reaction(mid, emoji, set) {
    try {
      await this.call('set_msg_emoji_like', { message_id: Number(mid), emoji_id: emoji, set }, this.actionSignal());
    } catch (error) {
      if (error instanceof OneBotError && error.unsupported) throw new Error('Reactions are not available on this OneBot implementation');
      throw error;
    }
  }

  // QQ lets the sender recall a message for about two minutes.
  async retractMessage({ message_id: id }) {
    const { chat, mid } = await this.message(id);
    if (!this.state.isSent(chat, mid)) throw new Error('OneBot retracts only messages this agent sent');
    await this.call('delete_msg', { message_id: Number(mid) }, this.actionSignal());
    return { message_id: id, retracted: true };
  }

  // Every attachment of a received message, each on its own: what could be
  // fetched comes back, and a notice says why the rest could not. A forwarded
  // chat comes as its transcript and the attachments it numbers, as far as
  // MAX_FILES and the operation's budget (catalog.mjs) reach.
  async getMedia({ message_id: id }) {
    const { chat } = await this.message(id);
    const route = this.state.route(id);
    const files = route?.files ?? [];
    if (!files.length) throw new Error('No OneBot attachment exists for that message');
    const signal = AbortSignal.any([this.actions.signal,
      AbortSignal.timeout(Math.max(ONEBOT_MEDIA_MS, this.config.sendTimeoutMs ?? 30_000) - 500)]);
    const common = { socket: this, fetchImpl: this.fetchImpl, chat, account: this.account, directory: this.state.mediaDirectory, signal };
    let fresh = null;
    const refresh = (file) => (fresh ??= this.freshFiles(id, route, signal)).then((list) => list.find(sameAttachment(file)) ?? null);
    const media = [];
    const failed = [];
    const forwarded = [];
    const fail = (label, error) => failed.push({ label, error });
    for (const file of files) {
      try {
        if (file.kind !== 'forward') media.push(await fetchMedia({ ...common, file, refresh }));
        else {
          const read = await readForward({ ...common, file });
          media.push(read.transcript);
          forwarded.push(...read.files);
        }
      } catch (error) { fail(`attachment ${file.id} "${file.name}"`, error); }
    }
    // A forwarded chat's attachments by the address it gave, numbered as its
    // transcript numbers them; the forwarding client wrote both.
    let skipped = 0;
    for (const [index, file] of forwarded.entries()) {
      const label = `forwarded #${index + 1} "${file.name}"`;
      if (media.length >= MAX_FILES) skipped += 1;
      else if (!file.url) fail(label, { reasons: 'the forwarded chat gave no download address' });
      else if (signal.aborted) fail(label, { reasons: 'out of time' });
      else {
        try { media.push(await fetchMedia({ ...common, file: { ...file, name: `#${index + 1} ${file.name}` }, forwarded: true })); }
        catch (error) { fail(label, error); }
      }
    }
    const lines = failed.map(({ label, error }) => `${label}: ${error.reasons ?? reasonOf(error)}`);
    if (lines.length > NOTICE_LINES) lines.splice(NOTICE_LINES, Infinity, `${lines.length - NOTICE_LINES} more failed`);
    if (skipped) lines.push(`${skipped} more attachments of the forwarded chat were not fetched: ${MAX_FILES} files per call at most`);
    if (!media.length) {
      if (failed.length === 1) throw failed[0].error;
      throw new Error(`OneBot could not fetch any attachment:\n${lines.join('\n')}`);
    }
    return lines.length ? { media, notice: lines.join('\n') } : { media };
  }

  // The message as the implementation has it now, for addresses that have
  // expired (QQ's download keys do): the route keeps the fresh attachments.
  // Lagrange's answer names no chat: there the same kind of chat and the same
  // message id say it is this message.
  async freshFiles(id, route, signal) {
    const raw = await this.call('get_msg', { message_id: Number(route.mid) }, signal);
    const chat = chatOf(raw, this.account.selfId) ?? (raw?.message_type === parseChat(route.chat).kind && raw.message_id != null
      && String(raw.message_id) === route.mid ? route.chat : null);
    if (chat !== route.chat || (raw.message_id != null && String(raw.message_id) !== route.mid)) {
      throw new Error('OneBot get_msg returned another message');
    }
    const fresh = messageFiles(raw, { chat: route.chat, account: this.account });
    this.state.recordRoute(id, { chat: route.chat, mid: route.mid,
      files: route.files.map((file) => fresh.find(sameAttachment(file)) ?? file) });
    return fresh;
  }

  // The connected chats: every group the account is in that is not "off", by
  // the policy at the time of the listing, then the private chats it reaches:
  // the owner's, and under "private": "friends" every friend.
  async listChats({ query = '', limit = 100, cursor } = {}) {
    if (cursor !== undefined) throw new Error('OneBot chat lists have no cursor');
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('OneBot limit must be between 1 and 500');
    if (typeof query !== 'string' || query.length > 200) throw new Error('Invalid OneBot chat query');
    const groups = await this.groups();
    const policy = this.policy();
    const privates = await this.privateChats(policy);
    const needle = query.toLocaleLowerCase();
    const chats = [
      ...groups.filter(({ chat }) => admitted(policy, this.account, chat)).map(({ chat, name }) => ({ chat_id: chat, name, chat_status: 'normal' })),
      ...privates.map(({ id, name }) => ({ chat_id: privateChat(id), name, chat_status: 'normal', chat_type: 'p2p' })),
    ].filter(({ name }) => (name ?? '').toLocaleLowerCase().includes(needle));
    return { chats: chats.slice(0, limit), has_more: chats.length > limit, next_cursor: null };
  }

  // The people listChats offers a private chat with, owner first. Where the
  // friend list cannot be read, or the implementation has none, the friends
  // are those who have written, as target() reaches them.
  async privateChats(policy) {
    const owner = this.account.ownerId;
    const known = new Map(this.state.correspondents().map((person) => [person.id, cleanName(person.name)]));
    if (policy.private !== 'friends') return [{ id: owner, name: known.get(owner) ?? null }];
    let friends = null;
    try { friends = await this.friends(this.actionSignal()); } catch { /* the fallback below */ }
    friends ??= [...known].map(([id, name]) => ({ id, name }));
    const others = friends.filter((friend) => friend.id !== owner);
    return [{ id: owner, name: friends.find((friend) => friend.id === owner)?.name ?? known.get(owner) ?? null }, ...others];
  }

  // The account's groups from get_group_list, kept for a minute: the model
  // may list chats several times in one turn, and a group the account has
  // joined meanwhile is listed a minute later at most.
  async groups() {
    if (this.groupList && this.now() < this.groupList.until) return this.groupList.groups;
    const list = await this.call('get_group_list', {}, this.actionSignal());
    if (!Array.isArray(list)) throw new Error('OneBot returned an invalid group list');
    const groups = list.slice(0, GROUP_LIST).map((group) => ({ chat: groupChat(group?.group_id), name: cleanName(group?.group_name) }))
      .filter(({ chat }) => parseChat(chat));
    this.groupList = { groups, until: this.now() + GROUP_LIST_MS };
    return groups;
  }

  // The account's friends from get_friend_list, kept for a minute as the
  // groups are; null where the implementation has no friend list. A friend
  // is named by the remark the account gave them, else their nickname. A kept
  // list that does not name `sought` is read again.
  async friends(signal, sought = null) {
    if (this.friendList && this.now() < this.friendList.until) {
      const { friends } = this.friendList;
      if (!sought || !friends || friends.some((friend) => friend.id === sought)) return friends;
    }
    let friends = null;
    try {
      const list = await this.call('get_friend_list', {}, signal);
      if (!Array.isArray(list)) throw new Error('OneBot returned an invalid friend list');
      const seen = new Set();
      friends = [];
      for (const friend of list.slice(0, FRIEND_LIST)) {
        const id = qqNumber(friend?.user_id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        friends.push({ id, name: cleanName(friend.remark) ?? cleanName(friend.nickname) });
      }
    } catch (error) {
      if (!(error instanceof OneBotError && error.unsupported)) throw error;
    }
    this.friendList = { friends, until: this.now() + GROUP_LIST_MS };
    return friends;
  }

  // One page of a connected group's members. OneBot hands over the whole
  // list at once: it is kept for a minute per group and paged here. The
  // page's people are remembered, so a mention by their name finds them.
  async listChatMembers(chat, { limit = 100, cursor } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('OneBot member limit must be between 1 and 200');
    if (cursor !== undefined && !MEMBER_CURSOR.test(String(cursor))) throw new Error('Invalid OneBot member cursor');
    const parsed = parseChat(chat);
    if (parsed?.kind === 'private') throw new Error(`A QQ private chat has no member list: ${chat} is this account and QQ ${parsed.id}`);
    const { id: group } = await this.target(chat);
    const members = await this.members(group);
    const start = cursor === undefined ? 0 : Number(cursor);
    const page = members.slice(start, start + limit);
    for (const member of page) if (member.name && !member.is_self) this.state.rememberPerson(chat, member.user_id, member.name);
    const more = start + limit < members.length;
    return { chat_id: chat, members: page, has_more: more, next_cursor: more ? String(start + limit) : null };
  }

  // A member is named by their group card, else their nickname. NapCat and
  // LLOneBot mark QQ's official bots only (is_robot): an ordinary account run
  // as a bot is unmarked, so an unmarked member is unknown, not a person.
  async members(group) {
    const cached = this.memberLists.get(group);
    if (cached && this.now() < cached.until) return cached.members;
    const list = await this.call('get_group_member_list', { group_id: Number(group) }, this.actionSignal());
    if (!Array.isArray(list)) throw new Error('OneBot returned an invalid member list');
    const seen = new Set();
    const members = [];
    for (const member of list) {
      if (members.length >= MEMBER_LIST) break;
      const id = qqNumber(member?.user_id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const self = id === this.account.selfId;
      members.push({ user_id: id, name: cleanName(member.card) ?? cleanName(member.nickname),
        is_bot: self || (member.is_robot === true ? true : null), is_self: self, deleted: false });
    }
    this.memberLists.delete(group);
    this.memberLists.set(group, { members, until: this.now() + GROUP_LIST_MS });
    while (this.memberLists.size > MEMBER_LISTS) this.memberLists.delete(this.memberLists.keys().next().value);
    return members;
  }

  // One page of a connected chat's messages, newest first. A cursor is the
  // next_cursor of the page before, naming its oldest message: the page is
  // what came before it. NapCat reads `message_seq` as that message's id,
  // LLOneBot as its own sequence number, Lagrange reads `message_id`; each
  // ignores the keys it does not know, and each returns the anchor itself,
  // which is left out here.
  async listChatMessages({ chat_id: chat, limit = 20, cursor, as = 'bot' }) {
    if (as !== 'bot') throw new Error('OneBot reads use this account only');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('OneBot limit must be between 1 and 50');
    let anchor = null;
    if (cursor !== undefined) {
      const match = HISTORY_CURSOR.exec(String(cursor));
      if (!match) throw new Error('Invalid OneBot history cursor; pass next_cursor exactly as a page returned it');
      anchor = { mid: String(Number(match[1])), time: Number(match[2]), seq: match[3] ?? null };
    }
    const { kind, id } = await this.target(chat);
    const count = anchor ? limit + 1 : limit;
    const page = await this.call(kind === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history', {
      [kind === 'group' ? 'group_id' : 'user_id']: Number(id), count,
      ...(anchor ? { message_seq: Number(anchor.seq ?? anchor.mid), message_id: Number(anchor.mid) } : {}),
    }, this.actionSignal());
    if (!Array.isArray(page?.messages)) throw new Error('OneBot returned an invalid message list');
    // The whole page is validated before any route is cached.
    for (const raw of page.messages) historyMessage(raw, { account: this.account, chat });
    // One that ignores the anchor answers with the newest messages, which
    // must not pass for older ones.
    if (anchor && page.messages.some((raw) => Math.floor(eventTime(raw) / 1000) > anchor.time)) {
      throw new Error('Older history is not available on this OneBot implementation; it answered with newer messages');
    }
    // The page comes oldest first and QQ times are whole seconds: reversed
    // before the stable sort, messages of the same second are newest first too.
    const newest = page.messages.map((raw) => ({ raw, mid: String(Number(raw.message_id)), at: eventTime(raw) }))
      .filter((entry) => entry.mid !== anchor?.mid).reverse().sort((a, b) => b.at - a.at).slice(0, limit);
    const names = new Map(this.state.people(chat).map((person) => [person.id, person.name]));
    // A private chat's history leaves out what its live lines leave out
    // (classify): lines to another program on the account, what the account
    // sent there that this connector did not, a stranger's `/` line. Neither
    // their text nor their attachments are kept.
    const policy = this.policy();
    const hidden = ({ self, bareText, message, route }) => kind === 'private' && (self ? !this.state.isSent(chat, route.mid)
      : classify({ kind, self, fromOwner: message.sender.id === this.account.ownerId, text: bareText }, policy) === 'drop');
    const items = newest.map(({ raw }) => historyMessage(raw, { account: this.account, chat, names })).filter((item) => item && !hidden(item));
    for (const { message, route } of items) {
      this.state.recordRoute(message.message_id, route);
      if (message.sender.type === 'user' && message.sender.name) this.state.rememberPerson(chat, message.sender.id, message.sender.name);
    }
    // Any message read says there may be more before it: an implementation
    // leaves out of a page what it cannot convert, so a short page is not the
    // end. The next page starts before the oldest message read, shown or not,
    // and the end is a page with nothing before its anchor.
    const oldest = newest.at(-1);
    return { chat_id: chat, messages: items.map((item) => item.message), has_more: Boolean(oldest),
      next_cursor: oldest ? historyCursor(oldest) : null };
  }

  // Stops delivering; the socket stays open, because the Core still sends
  // while it shuts down. Lines that arrive meanwhile are queued. A line
  // still being accepted is not waited for: it may wait on a send's answer,
  // and is then queued without being delivered.
  async stopSubscription() {
    this.stopping = true;
    this.running = false;
  }

  // Outstanding actions are cancelled first, so a send stuck on its answer
  // does not hold up shutdown.
  async stop() {
    this.actions.abort();
    await this.stopSubscription();
    await Promise.all([this.sendTail, ...this.chatTails.values()]);
    this.connection?.abort();
    await this.socketDone;
    await this.inbound;
    this.state.close();
  }
}
