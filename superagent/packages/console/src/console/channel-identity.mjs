// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clip } from './instance.mjs';

// Share only display strings between status and channel polls, never database
// handles, credentials or a full account. Revalidate on every poll, even
// within the short retention window. A failed lookup must be retried.
const profiles = new Map();
const MAX_PROFILES = 128;
const RETAIN_MS = 30_000;
let expiry;

async function stamp(file, optional = false) {
  try {
    const s = await fs.promises.stat(file, { bigint: true });
    if (!s.isFile()) throw new Error('Not a profile file');
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return '';
    throw error;
  }
}

async function version(file, sqlite) {
  if (!sqlite) return stamp(file);
  // A commit can change only the WAL. Don't reuse a projection during
  // a rollback-journal transaction, where SQLite may be exclusively locked.
  const [main, wal, journal] = await Promise.all([
    stamp(file), stamp(file + '-wal', true), stamp(file + '-journal', true),
  ]);
  return journal ? null : main + '/' + wal;
}

async function projection(file, fields, read) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return;
  const key = JSON.stringify([file, fields]);
  const sqlite = Array.isArray(fields);
  try {
    const current = await version(file, sqlite);
    const previous = profiles.get(key);
    if (current && previous?.version === current) return previous.value;
    profiles.delete(key);
    const value = await read();
    if (current && value && current === (await version(file, sqlite))) {
      if (profiles.size >= MAX_PROFILES) profiles.delete(profiles.keys().next().value);
      expiry ??= setTimeout(() => {
        profiles.clear();
        expiry = undefined;
      }, RETAIN_MS).unref();
      profiles.set(key, { version: current, value });
    }
    return value;
  } catch {
    profiles.delete(key);
    return;
  }
}

const ACCOUNT_FIELDS = new Map([
  ['telegram', 'bot_id AS account'],
  ['slack', 'bot_user_id AS account'],
  ['qq', 'app_id AS account'],
  ['onebot', 'self_id AS account'],
]);

function displayField(value, length = 120) {
  return typeof value === 'string' && value.trim() ? clip(value.trim(), length) : null;
}

function jsonAccount(file, kind) {
  return projection(file, kind, async () => {
    const value = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (kind === 'email') {
      return value?.imap && value?.smtp ? displayField(value.address, 320) : null;
    }
    return displayField(value.robotCode || value.clientId);
  });
}

function savedIdentity(dataDir, id, account, nickname) {
  // Only OneBot stores a nickname. Never open a connector client (it can
  // take over the running session) or use the owner's contact ID.
  const fields = [
    !account && ACCOUNT_FIELDS.get(id),
    id === 'onebot' && !nickname && 'self_name AS nickname',
  ].filter(Boolean);
  if (!fields.length) return;
  const file = path.join(dataDir, id, 'state.sqlite3');
  return projection(file, fields, () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 0');
      const row = db.prepare(`SELECT ${fields.join(', ')} FROM account WHERE singleton = 1`).get();
      if (row) return { account: displayField(row.account), nickname: displayField(row.nickname) };
    } finally {
      db.close();
    }
  });
}

export function channelIdentities(agent, live) {
  const mail = new Map((agent.emailAccounts ?? []).map(({ id, config }) => [id, config]));
  const ids = agent.connectors.flatMap((type) => type === 'email' && mail.size ? [...mail.keys()] : [type]);
  return Promise.all(ids.map(async (id) => {
    const primary = id === agent.channel;
    const state = live[id];
    let account = displayField(state?.account);
    let nickname = displayField(state?.nickname);
    if (mail.has(id)) {
      // The configured address takes precedence over a transport's internal ID.
      account = await jsonAccount(mail.get(id), 'email') || account;
    } else if (!primary && id === 'dingtalk') {
      account ||= await jsonAccount(path.join(agent.dataDir, 'dingtalk.json'), id);
    } else if (!primary) {
      const saved = await savedIdentity(agent.dataDir, id, account, nickname);
      account ||= saved?.account;
      nickname ||= saved?.nickname;
    }
    const channelName = !primary && agent.channelNames?.[id];
    return {
      id, primary,
      ...(channelName ? { channelName } : {}),
      ...(nickname ? { nickname } : {}),
      account: account || null,
    };
  }));
}
