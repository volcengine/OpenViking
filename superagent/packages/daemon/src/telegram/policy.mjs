// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { parseUniqueJson } from '../unique-json.mjs';

// The owner's hand-written list of groups the bot is connected to. Anyone can
// add a bot to a group, so a group that is not named is off and there is no
// "*". How closely the agent listens in a connected group is the Core's
// (listen.json). A typo must fail loudly rather than silently change a group,
// so unknown keys and repeated keys are errors.

const FILE_BYTES = 256 * 1024;
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function parsePolicy(text) {
  let value;
  try { value = parseUniqueJson(text); } catch (error) {
    throw new Error(String(error.message).startsWith('duplicate JSON key') ? `Telegram policy has a ${error.message}` : 'Telegram policy is not valid JSON');
  }
  if (!isObject(value)) throw new Error('Telegram policy must be a JSON object');
  for (const key of Object.keys(value)) {
    if (key !== 'groups') throw new Error(`Telegram policy key ${JSON.stringify(key.slice(0, 40))} is unknown`);
  }
  const groups = value.groups ?? {};
  if (!isObject(groups)) throw new Error('Telegram policy groups must be an object');
  const on = new Set();
  for (const [id, mode] of Object.entries(groups)) {
    if (!/^-[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
      throw new Error(`Telegram policy group id ${JSON.stringify(id.slice(0, 40))} must be a negative chat id, such as "-1001234567890"`);
    }
    if (mode !== 'on' && mode !== 'off') throw new Error(`Telegram policy group ${id} must be "on" or "off"`);
    if (mode === 'on') on.add(id);
  }
  return Object.freeze({ groups: on });
}

const EMPTY_POLICY = parsePolicy('{}');

// `<dataDir>/telegram/config.json`, read again whenever it changes. Missing
// means direct messages only. A changed file that does not parse keeps the
// last good policy, because a half-saved edit must not disconnect every group;
// with no good policy yet it is an error.
export class PolicyFile {
  constructor(directory, logger = null) {
    this.path = path.join(directory, 'config.json');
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
      if (stamp.startsWith('error:')) throw new Error(`Telegram policy cannot be read (${stamp.slice(6)})`);
      if (!stat) policy = EMPTY_POLICY;
      else if (!stat.isFile() || stat.size > FILE_BYTES) throw new Error(`Telegram policy must be a regular file of at most ${FILE_BYTES / 1024} KiB`);
      else policy = parsePolicy(fs.readFileSync(this.path, 'utf8'));
    } catch (error) {
      if (!this.policy) throw new Error(`${error.message}: ${this.path}`);
      this.stamp = stamp;
      this.logger?.warn('telegram_policy_invalid', { path: this.path, error: error.message });
      return this.policy;
    }
    this.stamp = stamp;
    this.policy = policy;
    return policy;
  }
}

// The chats the agent can hear and write to: the owner's direct chat and the
// groups that are on.
export function admitted(policy, account, chatId) {
  return chatId === account.chatId || policy.groups.has(chatId);
}
