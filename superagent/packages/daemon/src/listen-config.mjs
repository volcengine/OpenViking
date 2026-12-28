// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { InstanceLock } from './lock.mjs';
import { isRetryableFileReplace } from './platform/index.mjs';
import { parseUniqueJson } from './unique-json.mjs';

// `<dataDir>/listen.json`: which group lines wake the agent, per chat. The
// owner edits it by hand or through the agent, so a typo must fail loudly
// rather than silently change what a chat wakes on: unknown and repeated keys
// are errors.

export const LISTEN_LEVELS = Object.freeze(['mention', 'smart', 'all']);

const KEYS = new Set(['*', 'names', 'keywords', 'chats']);
const CHAT_KEYS = new Set(['level', 'keywords', 'focus']);
const FILE_BYTES = 256 * 1024;
const label = (key) => JSON.stringify(String(key).slice(0, 60));

function level(value, where, judge) {
  if (!LISTEN_LEVELS.includes(value)) throw new Error(`listen.json ${where} must be one of ${LISTEN_LEVELS.map((item) => `"${item}"`).join(', ')}`);
  // `smart` hands quiet-chat batches to a semantic judge; without one it
  // would silently behave like `mention`.
  if (value === 'smart' && !judge) throw new Error(`listen.json ${where} is "smart", which needs a judge backend that is not configured`);
  return value;
}

function words(value, where) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`listen.json ${where} must be a list of non-empty strings`);
  }
  return Object.freeze([...new Set(value)]);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Normalized form: `default` is the `"*"` level or null when unset, `chats` maps a Core chat id to
// `{ level, keywords, focus }` with `level` and `focus` null when unset.
export function parseListenConfig(text, { judge = false } = {}) {
  let value;
  try { value = parseUniqueJson(text); } catch (error) {
    throw new Error(String(error.message).startsWith('duplicate JSON key') ? `listen.json has a ${error.message}` : 'listen.json is not valid JSON');
  }
  if (!isObject(value)) throw new Error('listen.json must be a JSON object');
  for (const key of Object.keys(value)) if (!KEYS.has(key)) throw new Error(`listen.json key ${label(key)} is unknown`);
  const chatsInput = value.chats === undefined ? {} : value.chats;
  if (!isObject(chatsInput)) throw new Error('listen.json chats must be an object keyed by chat id');
  const chats = new Map();
  for (const [id, entry] of Object.entries(chatsInput)) {
    const where = `chats.${label(id)}`;
    if (!id.trim()) throw new Error('listen.json chats has an empty chat id');
    if (typeof entry === 'string') {
      chats.set(id, Object.freeze({ level: level(entry, where, judge), keywords: Object.freeze([]), focus: null }));
      continue;
    }
    if (!isObject(entry)) throw new Error(`listen.json ${where} must be a level or an object with level, keywords and focus`);
    for (const key of Object.keys(entry)) if (!CHAT_KEYS.has(key)) throw new Error(`listen.json ${where} key ${label(key)} is unknown`);
    if (entry.focus !== undefined && typeof entry.focus !== 'string') throw new Error(`listen.json ${where}.focus must be text`);
    chats.set(id, Object.freeze({
      level: entry.level === undefined ? null : level(entry.level, `${where}.level`, judge),
      keywords: words(entry.keywords, `${where}.keywords`),
      focus: entry.focus?.trim() || null,
    }));
  }
  return Object.freeze({
    default: value['*'] === undefined ? null : level(value['*'], '"*"', judge),
    names: words(value.names, 'names'),
    keywords: words(value.keywords, 'keywords'),
    chats,
  });
}

// Read again whenever the file's stat changes. A changed file that does not
// parse keeps the last good config, because a half-saved edit must not change
// every chat; the error is kept for /status. With no good config yet it
// throws, so an invalid file fails daemon start. Missing is `{}`.
export class ListenFile {
  constructor({ file, judge = false }) {
    if (!path.isAbsolute(file)) throw new Error('listen.json path must be absolute');
    this.path = file;
    this.judge = judge;
    this.stamp = null;
    this.config = null;
    this.error = null;
  }

  current() {
    let stat = null;
    let stamp = 'missing';
    try {
      stat = fs.statSync(this.path);
      stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (error) {
      if (error.code !== 'ENOENT') stamp = `error:${error.code}`;
    }
    if (stamp !== this.stamp) {
      try {
        if (stamp.startsWith('error:')) throw new Error(`listen.json cannot be read (${stamp.slice(6)})`);
        if (stat && (!stat.isFile() || stat.size > FILE_BYTES)) throw new Error(`listen.json must be a regular file of at most ${FILE_BYTES / 1024} KiB`);
        this.config = parseListenConfig(stat ? fs.readFileSync(this.path, 'utf8') : '{}', { judge: this.judge });
        this.error = null;
      } catch (error) {
        if (!this.config) throw new Error(`${error.message}: ${this.path}`);
        this.error = error.message;
      }
      this.stamp = stamp;
    }
    return { config: this.config, error: this.error };
  }

  defaultLevel() {
    return this.current().config.default ?? 'all';
  }

  level(chatId) {
    return this.current().config.chats.get(chatId)?.level ?? this.defaultLevel();
  }

  // Global keywords plus the chat's own.
  keywords(chatId) {
    const { config } = this.current();
    const own = config.chats.get(chatId)?.keywords ?? [];
    return own.length ? [...new Set([...config.keywords, ...own])] : config.keywords;
  }

  names() {
    return this.current().config.names;
  }

  focus(chatId) {
    return this.current().config.chats.get(chatId)?.focus ?? null;
  }
}

function listenBytes(file) {
  try { return fs.readFileSync(file); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// Windows can briefly deny an atomic rename while another reader has a
// handle open. Hand edits need not honor our lock, so check both snapshots
// after each delay. Missing and an existing empty JSON object are distinct.
function replaceListenFile(temporary, file, staged, original) {
  const delays = [10, 20, 40];
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      if (!isRetryableFileReplace(error, ['EPERM']) || attempt >= delays.length) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      const source = listenBytes(temporary);
      const target = listenBytes(file);
      if (!source?.equals(staged) || (original === null ? target !== null : !target?.equals(original))) {
        throw new Error('listen.json or its temporary file changed during replacement', { cause: error });
      }
    }
  }
}

// Locked read, `mutate` on the file's plain JSON value (in place), validate,
// then replace the file. The hand-written shape of untouched entries is kept.
// An invalid current file is not edited: its error is thrown for the owner.
export function updateListenFile(file, mutate, { judge = false } = {}) {
  const lock = new InstanceLock(`${file}.lock`);
  lock.acquire();
  try {
    const original = listenBytes(file);
    const text = original?.toString('utf8') ?? '{}';
    parseListenConfig(text, { judge });
    const value = parseUniqueJson(text);
    mutate(value);
    const next = `${JSON.stringify(value, null, 2)}\n`;
    const config = parseListenConfig(next, { judge });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const staged = Buffer.from(next);
      fs.writeFileSync(temporary, staged, { mode: 0o600, flag: 'wx' });
      replaceListenFile(temporary, file, staged, original);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return config;
  } finally {
    lock.release();
  }
}

// Writes `"*": "mention"` into the file, creating it, when it has no `"*"`;
// returns whether it wrote. A file with `"*"` is not touched; an invalid one
// throws its own error. For an instance whose manifest still has the legacy
// groupAddressedOnly switch on.
// TODO(2027-03-01): Remove no later than this date, with its call in daemon.mjs.
export function seedDefaultLevel(file, { judge = false } = {}) {
  if (new ListenFile({ file, judge }).current().config.default !== null) return false;
  let wrote = false;
  updateListenFile(file, (value) => {
    if (value['*'] !== undefined) return;
    value['*'] = 'mention';
    wrote = true;
  }, { judge });
  return wrote;
}

// A name or a keyword is found the same way. One with CJK characters matches
// as a substring, since CJK text has no spaces; any other needs a boundary on
// both sides, where a neighbouring CJK character counts as one ("问Vika一下"),
// so a short word does not fire inside a longer one ("ov" in "over").
const CJK = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]';
const WORD = `(?:(?!${CJK})[\\p{L}\\p{N}_])`;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const found = (text, word) => (new RegExp(CJK, 'u').test(word)
  ? text.toLowerCase().includes(word.toLowerCase())
  : new RegExp(`(?<!${WORD})${escape(word)}(?!${WORD})`, 'iu').test(text));

// A name is called when it appears in the line outside its @mention tags (an
// @mention is judged by the mention itself).
export function nameMatch(text, names, mentions = []) {
  let value = String(text ?? '');
  for (const mention of mentions ?? []) {
    if (typeof mention?.key === 'string' && mention.key) value = value.split(mention.key).join(' ');
    if (typeof mention?.name === 'string' && mention.name) value = value.split(`@${mention.name}`).join(' ');
  }
  return names.some((name) => found(value, name));
}

export function keywordMatch(text, keywords) {
  const value = String(text ?? '');
  return keywords.some((keyword) => found(value, keyword));
}
