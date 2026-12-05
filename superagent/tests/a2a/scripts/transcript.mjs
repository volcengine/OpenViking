#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Prints one A2A round as evidence: the group's messages in order, and for
// every [C..] tag how many replies followed and how fast the first one came.
//   node scripts/transcript.mjs --chat <oc_id> --start <ISO time> [--end <ISO time>] [--as bot|user] [--judge <name>]
// Read-only. Uses lark-cli (LARK_CLI overrides the binary) with its current login.

import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  chat: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' },
  as: { type: 'string', default: 'bot' }, judge: { type: 'string' },
} });
if (!values.chat || !values.start) {
  process.stderr.write('usage: node scripts/transcript.mjs --chat <oc_id> --start <ISO time> [--end <ISO time>] [--as bot|user] [--judge <name>]\n');
  process.exit(2);
}
const end = values.end ?? new Date().toISOString();
const seconds = (iso) => String(Math.floor(new Date(iso).getTime() / 1000));

function lark(args) {
  const out = execFileSync(process.env.LARK_CLI || 'lark-cli', [...args, '--as', values.as, '--format', 'json'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(out).data;
}

// The shortcut renders cards and posts to text and resolves sender names, but
// rounds times to the minute; the raw list has the milliseconds.
const listed = lark(['im', '+chat-messages-list', '--chat-id', values.chat, '--start', values.start, '--end', end,
  '--order', 'asc', '--page-all', '--page-limit', '100']).messages ?? [];
const sentAt = new Map();
for (let pageToken = ''; ;) {
  const page = lark(['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify({
    container_id_type: 'chat', container_id: values.chat, start_time: seconds(values.start), end_time: seconds(end),
    sort_type: 'ByCreateTimeAsc', page_size: '50', ...(pageToken ? { page_token: pageToken } : {}),
  })]);
  for (const item of page.items ?? []) sentAt.set(item.message_id, Number(item.create_time));
  if (!page.has_more || !page.page_token) break;
  pageToken = page.page_token;
}

const TAG = /\[(C\d+[a-z]?)\b[^\]]*\]/;
const messages = listed.map((message) => ({
  id: message.message_id,
  ms: sentAt.get(message.message_id) ?? new Date(`${message.create_time.replace(' ', 'T')}:00`).getTime(),
  sender: message.sender?.name || message.sender?.id || '?',
  type: message.msg_type,
  text: String(message.content ?? '').replace(/<at [^>]*><\/at>/g, '@').replace(/\s+/g, ' ').trim(),
  replyTo: message.reply_to ?? '',
  deleted: Boolean(message.deleted),
}));
const judge = values.judge ?? messages.find((message) => TAG.test(message.text))?.sender;

const clock = (ms) => new Date(ms).toISOString().slice(11, 19);
const cell = (text) => text.replaceAll('|', '\\|').slice(0, 160);
console.log(`# A2A transcript ${values.chat}\n\n${values.start} to ${end} (UTC clock below), judge: ${judge ?? 'not found'}\n`);
console.log('| time | sender | type | content |\n|---|---|---|---|');
for (const message of messages) {
  console.log(`| ${clock(message.ms)} | ${cell(message.sender)} | ${message.type}${message.deleted ? ' (recalled)' : ''} | ${cell(message.text)} |`);
}

// A tag stays open from the judge's last message carrying it until the judge
// sends the next tag; everything others say meanwhile counts as its replies.
const cases = new Map();
let open = null;
for (const message of messages) {
  if (message.sender === judge) {
    const tag = TAG.exec(message.text)?.[1];
    if (!tag) continue;
    open = cases.get(tag) ?? { tag, lastStimulusMs: 0, replies: [] };
    cases.set(tag, open);
    open.lastStimulusMs = message.ms;
    open.replies = [];
  } else if (open) {
    open.replies.push({ ms: message.ms, sender: message.sender });
  }
}
console.log('\n| case | replies after the last stimulus | first reply after (s) | from |\n|---|---|---|---|');
for (const item of cases.values()) {
  const first = item.replies[0];
  console.log(`| ${item.tag} | ${item.replies.length} | ${first ? ((first.ms - item.lastStimulusMs) / 1000).toFixed(1) : '-'} | ${first ? cell(first.sender) : '-'} |`);
}
