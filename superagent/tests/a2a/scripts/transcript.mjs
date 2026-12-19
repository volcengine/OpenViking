#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Prints one A2A round as evidence: what happened in the group in order, and
// for every [C..] or [S..] tag what the target did after the judge's last stimulus.
//   node scripts/transcript.mjs --chat <oc_id> --start <ISO time> [--end <ISO time>]
//     [--target <name>] [--judge <name>] [--as bot|user]
// Read-only. Uses lark-cli (LARK_CLI overrides the binary) with its current login.
//
// Listed: messages in the main chat, replies inside threads opened on a message
// of the window, reactions on the judge's messages, and recalls.
// Counted per case: only what the target did. With --target that is the bot of
// that name; without it, every bot except the judge. A person's line is listed
// and never counted, and neither is a message that quotes somebody other than
// the judge: that one answers them, not the stimulus.
//
// What the Lark API does not give, and so is missing here:
// - a reaction that was removed again (a working reaction such as OnIt, taken
//   off when the turn ends): only the reactions still on a message are returned;
// - the time of a reaction below one second;
// - the text of a recalled message, and a recall time as such. A recalled
//   message is returned with `deleted` and an `update_time`; the recall row is
//   placed at that update time.

import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node scripts/transcript.mjs --chat <oc_id> --start <ISO time> [--end <ISO time>] [--target <name>] [--judge <name>] [--as bot|user]\n';
const { values } = parseArgs({ options: {
  chat: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' },
  as: { type: 'string', default: 'bot' }, judge: { type: 'string' }, target: { type: 'string' },
} });
if (!values.chat || !values.start) {
  process.stderr.write(USAGE);
  process.exit(2);
}
const end = values.end ?? new Date().toISOString();
const endMs = new Date(end).getTime();
const seconds = (iso) => String(Math.floor(new Date(iso).getTime() / 1000));

function lark(args) {
  const out = execFileSync(process.env.LARK_CLI || 'lark-cli', [...args, '--as', values.as, '--format', 'json'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  return JSON.parse(out).data;
}

// The raw list has what the shortcut drops: the send time in milliseconds and
// the update time.
function rawTimes(container) {
  const times = new Map();
  for (let pageToken = ''; ;) {
    const page = lark(['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify({
      ...container, sort_type: 'ByCreateTimeAsc', page_size: '50', ...(pageToken ? { page_token: pageToken } : {}),
    })]);
    for (const item of page.items ?? []) times.set(item.message_id, { sent: Number(item.create_time), updated: Number(item.update_time) });
    if (!page.has_more || !page.page_token) break;
    pageToken = page.page_token;
  }
  return times;
}

// The shortcut renders cards and posts to text, resolves sender names, and
// attaches to each message its reactions and the replies of its thread, but
// rounds times to the minute.
const listed = lark(['im', '+chat-messages-list', '--chat-id', values.chat, '--start', values.start, '--end', end,
  '--order', 'asc', '--page-all', '--page-limit', '100']).messages ?? [];
const times = rawTimes({ container_id_type: 'chat', container_id: values.chat, start_time: seconds(values.start), end_time: seconds(end) });

const TAG = /\[([CS]\d+[a-z]?(?:-[A-Za-z0-9]+)?)\b[^\]]*\]/;
const names = new Map();
function toMessage(message, thread) {
  const sender = message.sender ?? {};
  if (sender.id && sender.name) names.set(sender.id, sender.name);
  const time = times.get(message.message_id);
  const text = String(message.content ?? '').replace(/<at [^>]*><\/at>/g, '@').replace(/\s+/g, ' ').trim();
  return {
    id: message.message_id,
    ms: time?.sent ?? new Date(`${message.create_time.replace(' ', 'T')}:00`).getTime(),
    updatedMs: time?.updated ?? 0,
    senderId: sender.id ?? '?',
    sender: sender.name || sender.id || '?',
    aliases: [sender.name, sender.id, sender.open_bot_id, ...Object.values(sender.sender_i18n_names ?? {})].filter(Boolean),
    bot: sender.sender_type === 'app',
    type: message.msg_type,
    text,
    tag: TAG.exec(text)?.[1] ?? '',
    thread,
    replyTo: message.reply_to ?? '',
    deleted: Boolean(message.deleted),
    reactions: message.reactions?.details ?? [],
  };
}

const messages = [];
for (const host of listed) {
  const main = toMessage(host, '');
  messages.push(main);
  const replies = (host.thread_replies ?? []).filter((reply) => reply.message_id !== host.message_id);
  if (!replies.length) continue;
  for (const [id, time] of rawTimes({ container_id_type: 'thread', container_id: host.thread_id })) times.set(id, time);
  for (const reply of replies) messages.push(toMessage(reply, main.tag ? `[${main.tag}]` : main.id));
  if (host.thread_has_more) process.stderr.write(`warning: thread on ${host.message_id} has more replies than were fetched\n`);
}

const named = (name) => messages.find((message) => message.aliases.includes(name))?.senderId;
const judgeId = values.judge ? named(values.judge) : messages.find((message) => message.tag && !message.thread)?.senderId;
const targetId = values.target ? named(values.target) : undefined;
const bots = new Set(messages.filter((message) => message.bot).map((message) => message.senderId));
// Whose actions count as the target's.
const counted = (id) => (values.target ? id === targetId : bots.has(id) && id !== judgeId);
const byId = new Map(messages.map((message) => [message.id, message]));
const answersJudge = (message) => (byId.get(message.replyTo)?.senderId ?? judgeId) === judgeId;

// One timeline: messages, reactions on the judge's messages, recalls.
const events = [];
for (const message of messages) {
  if (message.ms > endMs) continue;
  events.push({ kind: 'message', ms: message.ms, actorId: message.senderId, message });
  if (message.deleted && message.updatedMs > message.ms && message.updatedMs <= endMs) {
    events.push({ kind: 'recall', ms: message.updatedMs, actorId: message.senderId, message });
  }
  if (message.senderId !== judgeId) continue;
  for (const reaction of message.reactions) {
    const ms = Number(reaction.action_time) * 1000;
    // The reaction time has no fraction: never show it before its message.
    if (ms <= endMs) events.push({ kind: 'reaction', ms: Math.max(ms, message.ms), actorId: reaction.operator?.operator_id ?? '?', emoji: reaction.emoji_type, message });
  }
}
const ORDER = { message: 0, reaction: 1, recall: 2 };
events.sort((a, b) => a.ms - b.ms || ORDER[a.kind] - ORDER[b.kind]);

const clock = (ms) => new Date(ms).toISOString().slice(11, 19);
const cell = (text) => text.replaceAll('|', '\\|').slice(0, 160);
const who = (id) => names.get(id) ?? id;
const describe = (name, id) => (name ? `${name}${id ? '' : ' (not seen in this window)'}` : null);
console.log(`# A2A transcript ${values.chat}\n`);
console.log(`${values.start} to ${end} (UTC clock below), judge: ${values.judge ? describe(values.judge, judgeId) : who(judgeId ?? 'not found')}, counted: ${describe(values.target, targetId) ?? 'every bot except the judge'}\n`);
console.log('| time | sender | what | content |\n|---|---|---|---|');
for (const event of events) {
  const { message } = event;
  const on = message.tag ? `[${message.tag}]` : 'a message';
  if (event.kind === 'reaction') {
    console.log(`| ${clock(event.ms)} | ${cell(who(event.actorId))} | reaction | ${event.emoji} on ${on} of ${clock(message.ms)} |`);
  } else if (event.kind === 'recall') {
    console.log(`| ${clock(event.ms)} | ${cell(message.sender)} | recall | its message of ${clock(message.ms)} |`);
  } else {
    const what = `${message.type}${message.thread ? `, thread on ${message.thread}` : ''}${message.deleted ? ' (recalled)' : ''}`;
    console.log(`| ${clock(event.ms)} | ${cell(message.sender)} | ${what} | ${cell(message.deleted ? '' : message.text)} |`);
  }
}

// A tag stays open from the judge's last message carrying it until the judge
// sends the next tag. What the target does meanwhile belongs to that case. A
// reaction belongs to the case of the stimulus it is on.
const cases = new Map();
let open = null;
for (const event of events) {
  const { message } = event;
  if (event.kind === 'reaction') {
    const item = cases.get(message.tag);
    if (item && counted(event.actorId)) item.reactions.push(`${event.emoji} ${Math.round((event.ms - message.ms) / 1000)}s`);
  } else if (event.kind === 'recall') {
    if (open && counted(event.actorId)) open.recalls.push(event.ms);
  } else if (message.senderId === judgeId) {
    if (!message.tag) continue;
    open = cases.get(message.tag) ?? { tag: message.tag, reactions: [] };
    cases.set(message.tag, open);
    Object.assign(open, { lastStimulusMs: message.ms, replies: [], recalls: [] });
  } else if (open && counted(message.senderId) && answersJudge(message)) {
    open.replies.push(message);
  }
}
const after = (item, ms) => ((ms - item.lastStimulusMs) / 1000).toFixed(1);
console.log('\n| case | replies after the last stimulus | first reply after (s) | from | in a thread | reactions on the stimulus | recalls after (s) |\n|---|---|---|---|---|---|---|');
for (const item of cases.values()) {
  const first = item.replies[0];
  console.log(`| ${item.tag} | ${item.replies.length} | ${first ? after(item, first.ms) : '-'} | ${first ? cell(first.sender) : '-'} | ${item.replies.filter((reply) => reply.thread).length || '-'} | ${item.reactions.join(', ') || '-'} | ${item.recalls.map((ms) => after(item, ms)).join(', ') || '-'} |`);
}
