// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { parseUniqueJson } from '../unique-json.mjs';
import { groupChat } from './events.mjs';

// The owner's hand-written policy: which groups and private chats the account
// is connected to. How closely the agent listens in a group is the Core's
// (listen.json). A typo must fail loudly rather than silently change a group,
// so unknown keys and repeated keys are errors.

const KEYS = new Set(['groups', 'private', 'commandPrefixes']);
// Settings this file had before the Core decided which group lines wake the
// agent: each error says where the setting lives now.
const MOVED = {
  names: 'OneBot policy "names" moved to "names" in listen.json in the instance data directory',
  settleMs: 'OneBot policy "settleMs" was removed; the Core waits 3 s of quiet in every chat',
};
const MOVED_MODES = { ambient: 'all', mention: 'mention' };
const GROUP_VALUES = new Set(['on', 'off']);
const PRIVATE = new Set(['owner', 'friends']);
const FILE_BYTES = 256 * 1024;
const ENTRY_CHARS = 32;
const label = (key) => JSON.stringify(String(key).slice(0, 40));

function entries(value, key, max) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > max) throw new Error(`OneBot policy ${key} must be a list of at most ${max} entries`);
  for (const item of value) {
    if (typeof item !== 'string' || !item || [...item].length > ENTRY_CHARS
      || /[\u0000-\u001f\u007f]/.test(item) || /^\s/.test(item)) {
      throw new Error(`OneBot policy ${key} entries must be 1–${ENTRY_CHARS} characters of one-line text, not starting with a space`);
    }
  }
  return Object.freeze([...new Set(value)]);
}

export function parsePolicy(text) {
  let value;
  try { value = parseUniqueJson(text); } catch (error) {
    throw new Error(String(error.message).startsWith('duplicate JSON key') ? `OneBot policy has a ${error.message}` : 'OneBot policy is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('OneBot policy must be a JSON object');
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(MOVED, key)) throw new Error(MOVED[key]);
    if (!KEYS.has(key)) throw new Error(`OneBot policy key ${label(key)} is unknown`);
  }
  const groupsInput = value.groups === undefined ? {} : value.groups;
  if (!groupsInput || typeof groupsInput !== 'object' || Array.isArray(groupsInput)) throw new Error('OneBot policy groups must be an object');
  // A group that is not named takes the value of "*", which is "on" unless set.
  const groups = new Map();
  let otherGroups = 'on';
  for (const [id, mode] of Object.entries(groupsInput)) {
    if (id !== '*' && (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) {
      throw new Error(`OneBot policy group id ${label(id)} must be a group number or "*"`);
    }
    if (Object.hasOwn(MOVED_MODES, mode)) {
      const key = id === '*' ? '"*"' : `chat "${groupChat(id)}"`;
      throw new Error(`OneBot policy group ${id} is "${mode}": set it to "on", and set ${key} to "${MOVED_MODES[mode]}" in listen.json`);
    }
    if (!GROUP_VALUES.has(mode)) throw new Error(`OneBot policy group ${id} must be "on" or "off"`);
    if (id === '*') otherGroups = mode;
    else groups.set(id, mode);
  }
  const privateChats = value.private === undefined ? 'owner' : value.private;
  if (!PRIVATE.has(privateChats)) throw new Error('OneBot policy private must be "owner" or "friends"');
  return Object.freeze({
    groups, otherGroups, private: privateChats, commandPrefixes: entries(value.commandPrefixes, 'commandPrefixes', 50),
  });
}

export const EMPTY_POLICY = parsePolicy('{}');

// `<dataDir>/onebot/config.json`, read again whenever it changes. A changed
// file that does not parse keeps the last good policy, because a half-saved
// edit must not change every group; with no good policy yet it is an error.
// Missing is the empty policy: every group, and the owner's private chat.
export class PolicyFile {
  constructor(dataDir, logger = null) {
    if (!path.isAbsolute(dataDir)) throw new Error('OneBot data directory must be absolute');
    this.path = path.join(dataDir, 'onebot', 'config.json');
    this.logger = logger;
    this.stamp = null;
    this.policy = null;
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
    if (stamp === this.stamp) return this.policy;
    let policy;
    try {
      if (stamp.startsWith('error:')) throw new Error(`OneBot policy cannot be read (${stamp.slice(6)})`);
      if (!stat) policy = EMPTY_POLICY;
      else if (!stat.isFile() || stat.size > FILE_BYTES) throw new Error(`OneBot policy must be a regular file of at most ${FILE_BYTES / 1024} KiB`);
      else policy = parsePolicy(fs.readFileSync(this.path, 'utf8'));
    } catch (error) {
      if (!this.policy) throw new Error(`${error.message}: ${this.path}`);
      this.stamp = stamp;
      this.logger?.warn('onebot_policy_invalid', { path: this.path, error: error.message });
      return this.policy;
    }
    this.stamp = stamp;
    this.policy = policy;
    return policy;
  }
}

// Which chats exist for the agent: every group that is not "off" by its own
// entry, else by "*", and the owner's private chat or, with
// `"private": "friends"`, every private chat (normalizeMessage keeps friends
// only). Everything else is neither delivered nor answered.
export function admitted(policy, account, chat) {
  const match = /^(group|private):(\d+)$/.exec(String(chat ?? ''));
  if (!match || !account) return false;
  if (match[1] === 'group') {
    return /^[1-9]\d{0,15}$/.test(match[2]) && Number.isSafeInteger(Number(match[2]))
      && (policy.groups.get(match[2]) ?? policy.otherGroups) === 'on';
  }
  return match[2] === String(account.ownerId) || policy.private === 'friends';
}

// What becomes of an admitted line: `drop` is never shown, `context` reaches
// the Core marked `data.context_only` so it never wakes the agent, `event`
// reaches it as any line does. `text` is the message's `bareText` from
// normalizeMessage: what was typed, after a leading quote and @self.
export function classify({ kind, self, own, fromOwner, text }, policy) {
  // The agent's own words as an event would wake it with them. In a private
  // chat a line another client sent from the account is not shown either:
  // the Core submits every private line on its own, so it would cost a turn
  // of its own, and a leading `/` there would run as a daemon command.
  if (self) return own || kind === 'private' ? 'drop' : 'context';
  const typed = String(text ?? '').trimStart();
  const command = policy.commandPrefixes.some((prefix) => typed.startsWith(prefix));
  if (kind === 'private') {
    // A line to the other program on the account. Like its answers (above),
    // it is not shown: secrets typed there must not reach the model.
    if (command) return 'drop';
    // The Core runs a leading `/` in any direct chat as a daemon command for
    // whoever sent it (commands.mjs commandCandidate, daemon.mjs
    // handleSlashCommand), and /new or /model would change the session every
    // chat shares: only the owner's reach it.
    if (!fromOwner && typed.startsWith('/')) return 'drop';
    return fromOwner || policy.private === 'friends' ? 'event' : 'drop';
  }
  // A command to the other program is part of the conversation, not for the agent.
  return command ? 'context' : 'event';
}
