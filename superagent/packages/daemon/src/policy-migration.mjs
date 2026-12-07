// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chatId as dingTalkChat } from './dingtalk/events.mjs';
import { ListenFile, updateListenFile } from './listen-config.mjs';
import { groupChat } from './onebot/events.mjs';
import { parseUniqueJson } from './unique-json.mjs';

// TODO(2027-03-01): Remove no later than this date: this file and its calls in
// daemon.mjs and cli/src/onebot.mjs. Until then, the connector policies written before the
// Core decided which group lines wake the agent are rewritten into the new
// shape once: what they said about waking moves into listen.json, and the
// connector file keeps only which chats it connects. listen.json is written
// first and the connector file last, so an interrupted migration runs again
// to the same result.

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The file's plain JSON object, or null when it is absent or not a JSON object
// without repeated keys: the connector's own parser reports that.
function readObject(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const value = parseUniqueJson(text);
    return isObject(value) ? value : null;
  } catch { return null; }
}

function writeObject(file, value) {
  const { mode } = fs.statSync(file);
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: mode & 0o777 });
    fs.chmodSync(temporary, mode & 0o777);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// Adds to listen.json the chat levels, the default level and the names it
// does not have yet, in one write; returns what was added. A chat or `"*"`
// already there stays as it is. The `ambient` chats were woken by every line,
// so they get level `all` when the resulting default is not `all`. An invalid
// listen.json throws its own error.
function addToListen(listenFile, { chats = {}, ambient = [], level = null, names = [] }) {
  // Read and written as with a judge: whether `smart` may be used is the
  // daemon's to check when it reads the file next.
  const config = new ListenFile({ file: listenFile, judge: true }).current().config;
  const added = {};
  if ((config.default ?? level ?? 'all') !== 'all') {
    chats = { ...Object.fromEntries(ambient.map((id) => [id, 'all'])), ...chats };
  }
  const newChats = Object.entries(chats).filter(([id]) => !config.chats.has(id));
  if (newChats.length) added.chats = Object.fromEntries(newChats);
  if (level && config.default === null) added.default = level;
  const newNames = [...new Set(names)].filter((name) => !config.names.includes(name));
  if (newNames.length) added.names = newNames;
  if (!Object.keys(added).length) return null;
  updateListenFile(listenFile, (value) => {
    if (added.chats) {
      value.chats ??= {};
      for (const [id, chatLevel] of newChats) value.chats[id] ??= chatLevel;
    }
    if (added.default) value['*'] ??= added.default;
    if (added.names) value.names = [...(value.names ?? []), ...added.names];
  }, { judge: true });
  return added;
}

// `<dataDir>/onebot/config.json`: a group (or `"*"`) that was "ambient" or
// "mention" becomes "on", a named "mention" group gets level `mention` in
// listen.json, a named "ambient" one level `all` when the default is not
// `all`, and `"*": "mention"` the default level; `names` move to
// listen.json and `settleMs` goes. Returns what changed, or null when the
// file is absent or holds nothing old (it is then not rewritten).
export function migrateOneBotPolicy(dataDir, listenFile) {
  const file = path.join(dataDir, 'onebot', 'config.json');
  const value = readObject(file);
  if (!value) return null;
  const groups = isObject(value.groups) ? value.groups : {};
  const renamed = Object.entries(groups).filter(([, mode]) => mode === 'ambient' || mode === 'mention');
  if (!renamed.length && !Object.hasOwn(value, 'names') && !Object.hasOwn(value, 'settleMs')) return null;
  const chats = {};
  const ambient = [];
  let level = null;
  for (const [id, mode] of renamed) {
    if (id === '*') { if (mode === 'mention') level = 'mention'; } else if (mode === 'mention') chats[groupChat(id)] = 'mention';
    else ambient.push(groupChat(id));
  }
  // listen.json takes any name with something besides spaces in it.
  const given = Array.isArray(value.names) ? value.names : value.names === undefined ? [] : [value.names];
  const names = given.filter((name) => typeof name === 'string' && name.trim());
  const droppedNames = given.filter((name) => !names.includes(name));
  const listen = addToListen(listenFile, { chats, ambient, level, names });
  for (const [id] of renamed) groups[id] = 'on';
  delete value.names;
  delete value.settleMs;
  writeObject(file, value);
  return {
    path: file,
    groups: renamed.map(([id, mode]) => `${id}: ${mode}`),
    listen,
    ...(droppedNames.length ? { droppedNames } : {}),
  };
}

// `<dataDir>/dingtalk-policy.json`: each group route loses its `strategy`;
// a DWS "reply-only" group gets level `mention` in listen.json, a DWS
// "ambient" one level `all` when the default is not `all`. Returns what
// changed, or null when the file is absent or holds nothing old.
export function migrateDingTalkPolicy(dataDir, listenFile) {
  const file = path.join(dataDir, 'dingtalk-policy.json');
  const value = readObject(file);
  if (!value || !isObject(value.groups)) return null;
  const routes = Object.entries(value.groups).filter(([, route]) => isObject(route) && Object.hasOwn(route, 'strategy'));
  if (!routes.length) return null;
  const chats = Object.fromEntries(routes
    .filter(([, route]) => route.channel === 'dws' && route.strategy === 'reply-only')
    .map(([group]) => [dingTalkChat(group), 'mention']));
  const ambient = routes
    .filter(([, route]) => route.channel === 'dws' && route.strategy === 'ambient')
    .map(([group]) => dingTalkChat(group));
  const listen = addToListen(listenFile, { chats, ambient });
  const strategies = routes.map(([group, route]) => `${group}: ${route.strategy}`);
  for (const [, route] of routes) delete route.strategy;
  writeObject(file, value);
  return { path: file, strategies, listen };
}
