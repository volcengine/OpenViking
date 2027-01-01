// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Who wrote a Lark message, by name. A message event names its sender by id
// only, and the chat member list cannot name everyone: Lark caps it (at 100
// users for a bot) however large the group. So the Lark Connector reads the
// name back from the message itself (with_sender_name), which works in any
// group and for people of other organizations, once per person: a known
// person's name is reused. Group messages also wait for the audience lookup
// in parallel, with the same deadline. A timeout leaves the audience unknown.
//
// Lines keep their order within a chat. A line whose sender is being read
// waits for the name, never longer than WAIT_MS; the lines after it in its
// chat, and a recall or reaction about it, wait behind it. Other chats do not.
// A line whose name cannot be read goes out without one, and the Core names
// it as it would have (the member list, or the name the person last had).

const WAIT_MS = 3_000;
const MAX_READ = 50; // message ids in one read, as mget takes them
const MAX_READS = 2; // reads at a time
const RETRY_MS = 60_000; // after a failed read, lines go out unnamed this long
const NAME_TTL_MS = 24 * 60 * 60 * 1_000; // then read again, the line not waiting
const UNNAMED_TTL_MS = 10 * 60 * 1_000; // Lark gave no name: ask again after this
const MAX_NAMES = 5_000;

export class LarkSenderNames {
  constructor({ read, readChat = null, write, logger = null, waitMs = WAIT_MS, now = Date.now }) {
    this.readChat = readChat;
    this.read = read; // async (messageIds) => Map(messageId -> name)
    this.write = write; // (envelope) => void
    this.logger = logger;
    this.waitMs = waitMs;
    this.now = now;
    this.names = new Map(); // sender id -> { name, atMs }; '' when Lark gave none
    this.reading = new Map(); // sender id -> Promise<name | null>
    this.queue = []; // { messageId, senderId, resolve }
    this.active = 0;
    this.scheduled = false;
    this.retryAtMs = 0;
    this.waiting = new Set(); // lines waiting for a name, released by drain()
    this.pending = new Map(); // chat id or message id -> its last write still to go out
  }

  // Writes a Lark event now, or once its sender is named and what it must
  // follow has gone out.
  emit(envelope) {
    const chatId = envelope.kind === 'message.created' ? envelope.conversation?.id ?? null : null;
    const after = chatId ? this.pending.get(chatId)
      : envelope.subject?.type === 'message' ? this.pending.get(envelope.subject.id) : undefined;
    const named = chatId ? this.enrich(envelope) : envelope;
    if (!after && !(named instanceof Promise)) {
      this.write(named);
      return;
    }
    const written = Promise.all([after, named]).then(([, ready]) => this.write(ready))
      .catch((error) => this.logger?.warn?.('connector_event_rejected', { error: String(error?.message ?? error) }));
    for (const key of [chatId, chatId ? envelope.message?.id : null]) {
      if (!key) continue;
      this.pending.set(key, written);
      void written.finally(() => { if (this.pending.get(key) === written) this.pending.delete(key); });
    }
  }

  // Lines waiting for a name go out now, without it. The reads go on and
  // name the next lines of their people.
  async drain() {
    for (const release of [...this.waiting]) release(null);
    await Promise.allSettled([...this.pending.values()]);
  }

  // Start both lookups together so they share the same deadline and chat ordering.
  enrich(envelope) {
    const named = this.named(envelope);
    if (!this.readChat || envelope.conversation.type !== 'group' || envelope.data?.supported === false) return named;
    const chat = this.wait(this.readChat(envelope.conversation.id).catch(() => null));
    return Promise.all([named, chat]).then(([message, info]) => {
      if (typeof info?.external !== 'boolean') return message;
      return { ...message, conversation: { ...message.conversation, external: info.external } };
    });
  }

  // The message with its sender's name, or the promise of it.
  named(envelope) {
    const actor = envelope.actor;
    if (!actor?.id || actor.name || actor.id === 'bot' || !envelope.message?.id
      || envelope.data?.supported === false) return envelope;
    const withName = (name) => (name ? { ...envelope, actor: { ...actor, name } } : envelope);
    const known = this.known(actor.id, envelope.message.id);
    return known === undefined ? this.wait(this.lookup(envelope.message.id, actor.id)).then(withName) : withName(known);
  }

  // The name a person is known by ('' for none yet), or undefined when the
  // line must wait for it. A name older than NAME_TTL_MS is read again in
  // the background.
  known(senderId, messageId) {
    const entry = this.names.get(senderId);
    const age = entry ? this.now() - entry.atMs : Infinity;
    if (entry?.name) {
      if (age >= NAME_TTL_MS) void this.lookup(messageId, senderId);
      return entry.name;
    }
    if (age < UNNAMED_TTL_MS || this.now() < this.retryAtMs) return '';
    return undefined;
  }

  // One read per person at a time, batched with the others asked for in the
  // same turn of the event loop.
  lookup(messageId, senderId) {
    if (this.now() < this.retryAtMs) return Promise.resolve(null);
    let reading = this.reading.get(senderId);
    if (!reading) {
      reading = new Promise((resolve) => this.queue.push({ messageId, senderId, resolve }));
      this.reading.set(senderId, reading);
      if (!this.scheduled) {
        this.scheduled = true;
        setImmediate(() => {
          this.scheduled = false;
          this.pump();
        });
      }
    }
    return reading;
  }

  pump() {
    while (this.active < MAX_READS && this.queue.length > 0) void this.readBatch(this.queue.splice(0, MAX_READ));
  }

  async readBatch(batch) {
    this.active += 1;
    let names = null;
    try {
      names = await this.read(batch.map((entry) => entry.messageId));
    } catch (error) {
      this.retryAtMs = this.now() + RETRY_MS;
      this.logger?.warn?.('lark_sender_names_unreadable', { error: String(error?.message ?? error).slice(-500) });
    }
    this.active -= 1;
    for (const { messageId, senderId, resolve } of batch) {
      const name = names?.get(messageId) || null;
      if (names) this.remember(senderId, name ?? this.names.get(senderId)?.name ?? '');
      this.reading.delete(senderId);
      resolve(name);
    }
    this.pump();
  }

  remember(senderId, name) {
    this.names.delete(senderId);
    this.names.set(senderId, { name, atMs: this.now() });
    while (this.names.size > MAX_NAMES) this.names.delete(this.names.keys().next().value);
  }

  // A read as a line waits for it: WAIT_MS at most, or until drain().
  wait(reading) {
    return new Promise((resolve) => {
      const release = (name) => {
        clearTimeout(timer);
        this.waiting.delete(release);
        resolve(name);
      };
      const timer = setTimeout(() => release(null), this.waitMs);
      this.waiting.add(release);
      void reading.then(release);
    });
  }
}
