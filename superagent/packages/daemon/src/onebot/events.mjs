// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import { eventMessage } from '../connectors/protocol.mjs';

// OneBot v11 message events → canonical chat events. A message is
// (chat, message_id) within one account; the event id adds the send time
// because NapCat's message_id is a 32-bit hash that can repeat, and the Core
// deduplicates event ids for months.

const NAME_CHARS = 80;
const TEXT_CHARS = 16_000;
const MAX_SEGMENTS = 200;
const MAX_MENTIONS = 100;
export const MAX_FILES = 10;
const CARD_JSON_CHARS = 64 * 1024;
const CARD_TEXT_CHARS = 200;
const CARD_URL_CHARS = 512;
const STICKER_CHARS = 32;
const FACT_CHARS = 80;
const REACTIONS = 5;
const CHAT = /^(group|private):([1-9]\d{0,15})$/;
const MESSAGE = /^ob:((?:group|private):[1-9]\d{0,15}):(-?\d{1,16})$/;
const MARKER = /^[a-z][a-z0-9_]{0,23}$/;
const SUB_TYPES = { group: 'normal', private: 'friend' };

export const qqId = (value) => {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';
  return /^[1-9]\d{0,15}$/.test(text) && Number.isSafeInteger(Number(text)) ? text : null;
};

// NapCat's message_id is a signed hash: keep the sign, reject anything else.
const midOf = (value) => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d{1,16}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) ? String(number) : null;
};

export function groupChat(id) { return `group:${id}`; }
export function privateChat(id) { return `private:${id}`; }

export function parseChat(chatId) {
  const match = CHAT.exec(String(chatId ?? ''));
  return match && qqId(match[2]) ? { kind: match[1], id: match[2] } : null;
}

export function messageId(chat, mid) { return `ob:${chat}:${mid}`; }

export function parseMessageId(id) {
  const match = MESSAGE.exec(String(id ?? ''));
  if (!match || !parseChat(match[1]) || midOf(match[2]) !== match[2]) return null;
  return { chat: match[1], mid: match[2] };
}

export function cleanName(value) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim().slice(0, NAME_CHARS);
  return name || null;
}

// The account's own messages come back as `message_sent` (NapCat, LLOneBot)
// or as an ordinary `message` whose author is the account (Lagrange).
export function isSelf(raw, selfId) {
  return raw?.post_type === 'message_sent' || (raw?.user_id != null && String(raw.user_id) === String(selfId));
}

// A private chat is named after the other person: the author of an incoming
// message, the recipient (`target_id`) of one the account sent.
export function chatOf(raw, selfId) {
  if (raw?.message_type === 'group') {
    const id = qqId(raw.group_id);
    return id ? groupChat(id) : null;
  }
  if (raw?.message_type === 'private') {
    const id = qqId(isSelf(raw, selfId) ? raw.target_id : raw.user_id);
    return id ? privateChat(id) : null;
  }
  return null;
}

// OneBot `time` is seconds; NapCat falls back to milliseconds when the
// client gave it no time.
export function eventTime(raw) {
  const time = typeof raw?.time === 'string' && /^\d{1,16}$/.test(raw.time) ? Number(raw.time) : raw?.time;
  if (!Number.isSafeInteger(time) || time <= 0) return null;
  return time > 1e11 ? time : time * 1000;
}

// A CQ-code string (messagePostFormat=string) as the segments it stands for,
// so its media URLs, which carry download keys, never become text.
function cqSegments(text) {
  const unescape = (value) => value.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&');
  const segments = [];
  let last = 0;
  for (const match of text.matchAll(/\[CQ:([A-Za-z0-9_.-]+)((?:,[^\]]*)?)\]/g)) {
    if (match.index > last) segments.push({ type: 'text', data: { text: unescape(text.slice(last, match.index)) } });
    const data = {};
    for (const pair of match[2].split(',').slice(1)) {
      const at = pair.indexOf('=');
      if (at > 0) data[pair.slice(0, at)] = unescape(pair.slice(at + 1));
    }
    segments.push({ type: match[1], data });
    last = match.index + match[0].length;
  }
  if (last < text.length) segments.push({ type: 'text', data: { text: unescape(text.slice(last)) } });
  return segments;
}

function segmentsOf(raw) {
  const segments = typeof raw?.message === 'string' ? cqSegments(raw.message) : Array.isArray(raw?.message) ? raw.message : [];
  return segments.slice(0, MAX_SEGMENTS).map((segment) => ({
    type: typeof segment?.type === 'string' ? segment.type : '',
    data: segment?.data && typeof segment.data === 'object' && !Array.isArray(segment.data) ? segment.data : {},
  }));
}

// User ids the line @-mentions, so their names can be looked up before it is
// rendered. The author is not among them: the event carries the author's name.
export function namedUsers(raw) {
  const ids = new Set();
  for (const { type, data } of segmentsOf(raw)) {
    const id = type === 'at' ? qqId(data.qq) : null;
    if (id) ids.add(id);
  }
  return ids;
}

const httpUrl = (value) => typeof value === 'string' && value.length <= 8192 && /^https?:\/\//i.test(value) ? value : null;
const shortString = (value) => (typeof value === 'string' && value && value.length <= 1024
  && !/[\u0000-\u001f\u007f]/.test(value) ? value : null);
// An address on the implementation's own machine: NapCat gives one in place
// of a download address when enableLocalFile2Url is off.
export const localPath = (value) => typeof value === 'string' && /^(?:file:|\/|[A-Za-z]:[\\/])/i.test(value);
const fileSize = (value) => {
  const size = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
};

// The name to show for an attachment. Dialects disagree on the field, and
// some put a URL or an opaque media code in `file`; only a file-like name is used.
function fileName(data, fallback) {
  for (const value of [data.name, data.file_name, data.filename, data.file]) {
    const name = typeof value === 'string' && !value.includes('://') ? cleanName(value) : null;
    if (name && (value !== data.file || /\.[A-Za-z0-9]{1,8}$/.test(name))) return name;
  }
  return fallback;
}

// The download address is `url` only. `file` can be a name the sender chose,
// and a name that looks like an address must not become one. The
// implementation's own `path` is never kept: it names a file on its machine;
// `local` says only that its `url` was one.
function media(kind, data, fallback) {
  const local = shortString(data.file) && !data.file.includes('://') && !data.file.startsWith('base64:') ? data.file : null;
  return {
    kind, name: fileName(data, fallback), file: local, fileId: shortString(data.file_id), fileHash: shortString(data.file_hash),
    url: httpUrl(data.url), size: fileSize(data.file_size), ...(localPath(data.url) ? { local: true } : {}),
  };
}

const MEDIA_KINDS = new Map([['file', ['file', 'file']], ['video', ['video', 'video.mp4']], ['record', ['audio', 'voice.amr']]]);

// A value shown inside a bracket marker: one line, bounded, without the
// brackets or `=` that would end the marker or pass for another field.
function fact(value, max = FACT_CHARS) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = cleanName(String(value).replace(/[[\]=]/g, ' '))?.replace(/\s+/g, ' ').slice(0, max).trim();
  return text || null;
}

const marker = (...parts) => `[${parts.filter(Boolean).join(' ')}]`;

const faceId = (value) => {
  const id = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return /^\d{1,6}$/.test(id) ? String(Number(id)) : null;
};

// A small QQ face: its id is what a reaction takes back (face_<id>); NapCat
// also passes the face's own text ("/微笑") in the raw element.
function faceText(data) {
  const id = faceId(data.id);
  if (!id) return '[face]';
  return marker('face', `id=${id}`, fact(data.raw?.faceText, STICKER_CHARS));
}

// A dice or rock-paper-scissors face shows its result.
function resultText(type, data) {
  const result = typeof data.result === 'number' || typeof data.result === 'string' ? String(data.result) : '';
  return marker(type, /^\d{1,3}$/.test(result) ? String(Number(result)) : null);
}

function locationText(data) {
  const lat = coordinate(data.lat, 90);
  const lon = coordinate(data.lon, 180);
  return marker('location', fact(data.title), fact(data.content), lat !== null && lon !== null ? `${lat},${lon}` : null);
}

function coordinate(value, bound) {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d{1,3}(\.\d{1,12})?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) && Math.abs(number) <= bound ? String(number) : null;
}

function contactText(data) {
  const type = data.type === 'qq' || data.type === 'group' ? data.type : null;
  const id = type ? qqId(data.id) : null;
  return marker('contact', id && type, id);
}

function musicText(data) {
  return marker('music', fact(data.title), shareUrl(data.url) && !/[[\]]/.test(data.url) ? data.url : null);
}

// Stickers are images to QQ but words to a reader: a custom face (sub_type 1),
// a market face (emoji_id), or an image whose summary names it, such as
// "[动画表情]". "[图片]" is Lagrange's summary for any ordinary picture.
function isSticker(data) {
  const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
  return Number(data.sub_type ?? data.subType) === 1 || data.emoji_id != null
    || (/^\[.+\]$/.test(summary) && summary !== '[图片]');
}

function stickerText(data) {
  const summary = cleanName(data.summary)?.slice(0, STICKER_CHARS);
  if (!summary || summary === '[图片]') return '[sticker]';
  return summary.startsWith('[') ? summary : `[${summary}]`;
}

// A share card or mini-app is a JSON blob of the sender's choosing: only its
// headline and link are shown, bounded, never the JSON itself.
function cardText(data) {
  let value = data.data;
  if (typeof value === 'string') {
    if (value.length > CARD_JSON_CHARS) return '[card]';
    try { value = JSON.parse(value); } catch { return '[card]'; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '[card]';
  const meta = value.meta && typeof value.meta === 'object'
    ? Object.values(value.meta).filter((item) => item && typeof item === 'object').slice(0, 5) : [];
  const headline = [...new Set([value.prompt, ...meta.flatMap((item) => [item.title, item.desc])]
    .map((item) => (typeof item === 'string' ? cleanName(item.replace(/\s+/g, ' ')) : null)).filter(Boolean))]
    .slice(0, 2).join(' ').slice(0, CARD_TEXT_CHARS);
  const url = meta.flatMap((item) => [item.jumpUrl, item.qqdocurl, item.url]).find(shareUrl);
  return ['[card]', headline, url].filter(Boolean).join(' ');
}

function shareUrl(value) {
  if (typeof value !== 'string' || value.length > CARD_URL_CHARS || !/^https?:\/\//i.test(value)) return false;
  try {
    // Media links carry a download key; a card's share link has none.
    return !new URL(value).searchParams.has('rkey') && !/[\s\u0000-\u001f\u007f]/.test(value);
  } catch { return false; }
}

// One message's segments as text, mentions, attachments and the quoted
// message. `bareText` skips the leading quote and @self that addressing the
// account puts first, so a command prefix can be checked on what was typed.
// `inline`, when given, returns the text that stands for an attachment where
// it appears; a live line lists attachments separately instead.
function render(raw, { chat, account, names, inline = null }) {
  const selfId = String(account.selfId);
  const pieces = [];
  const bare = [];
  const mentions = new Map();
  const files = [];
  const stickers = [];
  let replyTo = null;
  let leading = true;
  for (const { type, data } of segmentsOf(raw)) {
    let piece = '';
    let addressing = false;
    if (type === 'text') {
      piece = typeof data.text === 'string' ? data.text : '';
      addressing = !piece.trim();
    } else if (type === 'at') {
      if (data.qq === 'all') piece = '@全体成员';
      else {
        const id = qqId(data.qq);
        if (!id) continue;
        const name = id === selfId ? cleanName(account.selfName) : cleanName(names.get(id)) ?? cleanName(data.name);
        piece = `@${name ?? id}`;
        if (!mentions.has(id)) mentions.set(id, name ?? null);
        if (id === selfId) addressing = true;
      }
    } else if (type === 'reply') {
      const mid = midOf(data.id);
      if (mid && !replyTo) replyTo = messageId(chat, mid);
      addressing = true;
    } else if (type === 'image' || type === 'mface') {
      // A sticker reads as its words, and its picture can still be fetched.
      const sticker = type === 'mface' || isSticker(data);
      const file = sticker ? { ...media('image', data, 'sticker'), name: 'sticker', sticker: true } : media('image', data, 'image');
      const list = sticker ? stickers : files;
      if (list.length < MAX_FILES) list.push(file);
      piece = `${sticker ? stickerText(data) : ''}${inline?.(file) ?? ''}`;
    } else if (MEDIA_KINDS.has(type)) {
      const [kind, fallback] = MEDIA_KINDS.get(type);
      const file = media(kind, data, fallback);
      if (files.length < MAX_FILES) files.push(file);
      piece = inline?.(file) ?? '';
    } else if (type === 'forward') {
      piece = '[forwarded chat]';
      const id = shortString(data.id);
      if (id && files.length < MAX_FILES) {
        files.push({ kind: 'forward', name: 'forwarded-chat.txt', file: id, fileId: null, url: null, size: null });
      }
    } else if (type === 'json') piece = cardText(data);
    else if (type === 'face') piece = faceText(data);
    else if (type === 'dice' || type === 'rps') piece = resultText(type, data);
    else if (type === 'location') piece = locationText(data);
    else if (type === 'contact') piece = contactText(data);
    else if (type === 'music') piece = musicText(data);
    else if (type === 'markdown') piece = typeof data.content === 'string' && data.content ? data.content.slice(0, TEXT_CHARS) : '[markdown]';
    else piece = MARKER.test(type) ? `[${type}]` : '[unsupported]';
    pieces.push(piece);
    if (leading && addressing) continue;
    leading = false;
    bare.push(piece);
  }
  return {
    text: pieces.join('').trim().slice(0, TEXT_CHARS),
    bareText: bare.join('').trim().slice(0, TEXT_CHARS),
    mentions: [...mentions].map(([id, name]) => ({ id, name })),
    // Stickers come after the real attachments, within the same bound.
    files: [...files, ...stickers].slice(0, MAX_FILES).map((file, index) => ({ id: String(index), ...file })),
    replyTo,
  };
}

// The text of a message's segments alone, as a forwarded chat's nodes carry
// them, each attachment shown where it is by `inline`.
export function segmentText(message, { chat, account, inline = null }) {
  return render({ message }, { chat, account, names: new Map(), inline }).text;
}

// A message's attachments as its route keeps them, from a fresh copy (get_msg).
export function messageFiles(raw, { chat, account }) {
  return render(raw, { chat, account, names: new Map() }).files;
}

const ATTACHMENT_TYPES = new Set(['image', 'file', 'video', 'audio']);

const attachmentsOf = (files) => files.map((file) => ({
  id: file.id, type: ATTACHMENT_TYPES.has(file.kind) ? file.kind : 'file', name: file.name, ...(file.size !== null ? { size: file.size } : {}),
}));

// A message of stickers alone stays a text message: stickers are words to a reader.
function messageType(files) {
  const real = files.filter((file) => !file.sticker);
  if (!real.length) return 'text';
  return real.every((file) => file.kind === 'image') ? 'image' : 'file';
}

// The Core's metadataTag (runtime-input.mjs): the same encoding on a history
// line as on a live one.
const tag = (value) => String(value).replace(/[\s[\]%]/g, (character) => encodeURIComponent(character));

const attachmentLine = (file) => `[attachment type=${tag(file.type)} id=${tag(file.id)}`
  + `${file.name ? ` name=${tag(file.name)}` : ''}${file.size !== undefined ? ` size=${file.size}` : ''}]`;

function senderName(raw, names, id) {
  return cleanName(raw.sender?.card) ?? cleanName(raw.sender?.nickname) ?? cleanName(names.get(id));
}

// The canonical event and what the client needs to classify, queue and route
// it; null when it is not a fresh message of this account. Admission (which
// chats exist) and classification are the caller's.
export function normalizeMessage(raw, { account, instance = 'onebot', names = new Map() }) {
  if (raw?.post_type !== 'message' && raw?.post_type !== 'message_sent') return null;
  if (!SUB_TYPES[raw.message_type] || raw.sub_type !== SUB_TYPES[raw.message_type]) return null;
  const selfId = String(account.selfId);
  if (raw.self_id != null && String(raw.self_id) !== selfId) return null;
  const chat = chatOf(raw, selfId);
  const mid = midOf(raw.message_id);
  const userId = qqId(raw.user_id);
  const at = eventTime(raw);
  if (!chat || !mid || !userId || at === null) throw new Error('Invalid OneBot message identity');
  if (at < account.activatedAt) return null;
  const self = isSelf(raw, selfId);
  const { text, bareText, mentions, files, replyTo } = render(raw, { chat, account, names });
  if (!text && !files.length) return null;
  // The Core takes at most 100 mentions. The text still shows every @, and
  // the agent's own is kept so that the line still mentions it.
  const listed = mentions.length > MAX_MENTIONS
    ? [...mentions.filter((item) => item.id === selfId), ...mentions.filter((item) => item.id !== selfId)].slice(0, MAX_MENTIONS)
    : mentions;
  const name = self ? cleanName(account.selfName) ?? senderName(raw, names, userId) : senderName(raw, names, userId);
  const actorId = self ? selfId : userId;
  const id = messageId(chat, mid);
  const envelope = eventMessage('onebot', {
    instance, id: `${selfId}:${chat}:${mid}:${Math.floor(at / 1000)}`, kind: 'message.created', occurred_at: at,
    subject: { type: 'conversation', id: chat },
    actor: { id: actorId, type: self ? 'bot' : 'user', ...(name ? { name } : {}) },
    conversation: { id: chat, type: raw.message_type === 'group' ? 'group' : 'p2p', tenant_id: selfId },
    message: { id, type: messageType(files), parent_id: replyTo, mentions: listed },
    content: { text, attachments: attachmentsOf(files) },
    reply_route: { action: 'message.reply', input: { message_id: id } },
  });
  const people = new Map();
  for (const [user, label] of [...(self ? [] : [[userId, name]]), ...mentions.map((item) => [item.id, item.name])]) {
    if (label && user !== selfId && !people.has(user)) people.set(user, label);
  }
  return { envelope, id, chat, mid, userId, self, text, bareText, files, people: [...people] };
}

// History is context, never a new event: it keeps the account's own and old
// messages, without the activation cutoff.
export function historyMessage(raw, { account, chat, names = new Map() }) {
  const parsed = parseChat(chat);
  const selfId = String(account.selfId);
  const mid = midOf(raw?.message_id);
  const userId = qqId(raw?.user_id);
  const at = eventTime(raw);
  const inChat = parsed?.kind === 'group' ? qqId(raw?.group_id) === parsed.id
    : parsed?.kind === 'private' && raw?.message_type === 'private' && (userId === parsed.id || userId === selfId);
  if (!mid || !userId || at === null || !inChat) throw new Error('Invalid OneBot history message identity');
  const self = isSelf(raw, selfId);
  const { text, bareText, files } = render(raw, { chat, account, names });
  if (!text && !files.length) return null;
  const attachments = attachmentsOf(files);
  const id = messageId(chat, mid);
  const content = [text, ...attachments.map(attachmentLine)].filter(Boolean).join('\n');
  return {
    // `conversation` lets the Core route a reply to a message it only saw here.
    message: { message_id: id, chat_id: chat, conversation: { id: chat, tenant_id: selfId, thread_id: null },
      create_time: String(at), msg_type: messageType(files),
      sender: { id: self ? selfId : userId, name: self ? cleanName(account.selfName) ?? senderName(raw, names, userId) : senderName(raw, names, userId),
        type: self ? 'bot' : 'user' },
      content, attachments },
    route: { chat, mid, files },
    // What the client classifies it by, as a live line.
    self, bareText,
  };
}

// A recall or a reaction notice as facts: the message it is about, who acted
// and, for a reaction, its faces and whether they were added; null for any
// other notice. NapCat and LLOneBot name the reacting person in user_id of
// group_msg_emoji_like; Lagrange sends `reaction` with operator_id and code.
// friend_recall is not read: a private line cannot be context only.
export function parseNotice(raw, selfId) {
  if (raw?.post_type !== 'notice') return null;
  if (raw.self_id != null && String(raw.self_id) !== String(selfId)) return null;
  const group = qqId(raw.group_id);
  const mid = midOf(raw.message_id);
  const at = eventTime(raw);
  if (!group || !mid || at === null) return null;
  const chat = groupChat(group);
  if (raw.notice_type === 'group_recall') {
    const author = qqId(raw.user_id);
    const actor = qqId(raw.operator_id) ?? author;
    return actor ? { type: 'recall', chat, mid, at, actor, author } : null;
  }
  const lagrange = raw.notice_type === 'reaction';
  if (raw.notice_type !== 'group_msg_emoji_like' && !lagrange) return null;
  const actor = qqId(lagrange ? raw.operator_id : raw.user_id);
  const faces = lagrange ? [raw.code] : Array.isArray(raw.likes) ? raw.likes.map((like) => like?.emoji_id) : [];
  const ids = [...new Set(faces.map(faceId).filter(Boolean))].slice(0, REACTIONS);
  // NapCat before is_add knew additions only.
  const added = lagrange ? { add: true, remove: false }[raw.sub_type] : raw.is_add !== false;
  return actor && ids.length && typeof added === 'boolean' ? { type: 'reaction', chat, mid, at, actor, faces: ids, added } : null;
}

// The canonical events of a parsed notice, as the Core takes Lark's: the
// message acted on is the parent and the subject, so a recall shares the fate
// of the line it withdraws (listen.mjs): the agent is told of one it was shown,
// and one of a line it never saw stays unseen. Their own message ids stand for
// the notice, not for a message anyone could quote.
export function noticeEvents(notice, { account, instance = 'onebot', name = null }) {
  const selfId = String(account.selfId);
  const target = messageId(notice.chat, notice.mid);
  const local = (prefix, id) => `${prefix}_${createHash('sha256').update(JSON.stringify([instance, id])).digest('hex').slice(0, 40)}`;
  const event = (id, kind, type, text, data, route) => eventMessage('onebot', {
    instance, id, kind, occurred_at: notice.at, subject: { type: 'message', id: target },
    actor: { id: notice.actor, type: 'user', ...(name ? { name } : {}) },
    conversation: { id: notice.chat, type: 'group', tenant_id: selfId },
    message: { id: local(type === 'recall' ? 'rc' : 're', id), type, parent_id: target, mentions: [] },
    content: { text }, reply_route: route, data: { target_message_id: target, ...data },
  });
  const base = `${selfId}:${notice.chat}:${notice.mid}:${Math.floor(notice.at / 1000)}`;
  if (notice.type === 'recall') {
    const by = notice.author && notice.author !== notice.actor ? ` by QQ ${notice.author}` : '';
    return [event(`${base}:recall:${notice.actor}`, 'message.recalled', 'recall', `[recalled a message${by}]`, {}, null)];
  }
  return notice.faces.map((face) => event(`${base}:reaction:${notice.actor}:${face}:${notice.added ? 1 : 0}`,
    notice.added ? 'message.reaction.created' : 'message.reaction.deleted', 'reaction',
    `[${notice.added ? '' : 'removed '}reaction face id=${face}]`, { emoji_type: `face_${face}` },
    { action: 'message.reply', input: { message_id: target } }));
}
