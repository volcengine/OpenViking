// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { lookupMemberName, sanitizeMemberName } from './roster.mjs';
import { opaqueRef } from './logger.mjs';
import { normalizeEvent } from './event.mjs';
import { isCompactTools } from './actions/tools.mjs';

// Runtime-neutral authenticated envelope shared by every adapter. Untrusted
// content stays on one physical line so it cannot forge metadata.

// The submit-item contract shared by every runtime backend: a text line with an
// optional inbound seq and delivery receipt id.
export function eventDeliveryItem(event, seq = event.seq, overrides = {}) {
  return {
    seq, text: formatInboundLine(event),
    conversationKey: event.conversationKey,
    scopeKey: event.scopeKey,
    scope: { kind: event.source, key: event.scopeKey, conversationKey: event.conversationKey },
    chatType: event.kind.startsWith('message.') ? event.chatType : null,
    // A few quick reactions are one input, in a direct chat as in a group.
    batched: event.kind.startsWith('message.reaction.'),
    ...(event.replyRoute ? { target: {
      connector: event.connectorInstance, ...event.replyRoute,
      chatId: event.chatId, threadId: event.threadId, messageId: event.messageId,
    } } : {}),
    ...overrides,
  };
}

// Percent-encodes what would break a tag (whitespace, brackets) and `%` itself,
// so readMetadataTag gives back the exact id a tool argument copied from a tag.
export function metadataTag(value) {
  return String(value).replace(/[\s\[\]%]/g, (character) => encodeURIComponent(character));
}

export function readMetadataTag(value) {
  return decodeURIComponent(value);
}

// Connectors whose platform ids and file names are plain facts everyone in
// the chat can see (a QQ number, a file's name), so the line carries them.
const PLAIN_FACTS = new Set(['onebot']);
export const plainFacts = (source) => PLAIN_FACTS.has(source);

// A person's platform id beside the name they chose: the name is a label
// anyone can change, the id is what the Connector authenticated.
export function userIdTag(source, senderType, senderId, key = 'user_id') {
  return PLAIN_FACTS.has(source) && senderId && !BOT_SENDERS.has(senderType) ? ` ${key}=${metadataTag(senderId)}` : '';
}

function replyToUserIdTag(source, replyTo) {
  return replyTo?.kind === 'user' ? userIdTag(source, replyTo.senderType, replyTo.senderId, 'reply_to_user_id') : '';
}

// Whom the @s in the text call, in text order. A OneBot chat's tenant is the
// account itself, already told apart by mention=me.
function mentionedUserIdsTag(message) {
  if (!PLAIN_FACTS.has(message.source)) return '';
  const ids = [...new Set((message.mentions ?? []).map((mention) => mention?.id)
    .filter((id) => typeof id === 'string' && id && id !== message.tenantKey))];
  return ids.length ? ` mentioned_user_ids=${ids.map((id) => metadataTag(id).replaceAll(',', '%2C')).join(',')}` : '';
}

const ATTACHMENT_NAME_CHARS = 200;

function attachmentMarker(item, plain) {
  const fields = [`type=${metadataTag(item.type)}`, `id=${metadataTag(item.id)}`];
  if (plain && typeof item.name === 'string') {
    // Control characters would become spaces on the line and split the tag.
    const name = [...item.name.replace(/[\u0000-\u001f\u007f]/g, ' ')].slice(0, ATTACHMENT_NAME_CHARS).join('');
    if (name.trim()) fields.push(`name=${metadataTag(name)}`);
  }
  if (plain && Number.isSafeInteger(item.size) && item.size >= 0) fields.push(`size=${item.size}`);
  return `[attachment ${fields.join(' ')}]`;
}

function eventContent(event) {
  const plain = PLAIN_FACTS.has(event.source);
  return [event.title, event.content,
    ...(event.attachments ?? []).map((item) => attachmentMarker(item, plain)),
  ].filter(Boolean).join('\n');
}

export function formatEventLine(event) {
  const fields = [
    `source=${metadataTag(event.source)}`,
    ...(event.connectorInstance !== event.source ? [`instance=${metadataTag(event.connectorInstance)}`] : []),
    `kind=${metadataTag(event.kind)}`,
    // A non-chat event that can be answered (a mail) carries its reply target.
    ...(event.messageId ? [`message_id=${metadataTag(event.messageId)}`] : []),
    `event=${metadataTag(event.eventId)}`,
    `subject=${metadataTag(event.subject.type)}:${metadataTag(event.subject.id)}`,
    `time=${isoMinute(event.createTimeMs)}`,
    ...(event.actor ? [`actor=${metadataTag(event.actor.type)}:${metadataTag(event.actor.id)}`] : []),
  ];
  return `[${fields.join(' ')}] ${oneLine(eventContent(event))}`;
}

const SKILL_OPEN = '<openviking_skills>';
const SKILL_CLOSE = '</openviking_skills>';
const SKILL_TURN_MAX_BYTES = 3_200;
const SKILL_NOTE = /^- (?:Descriptions omitted to fit the Skill budget|\d+ more Skill\(s\) not shown)$/;

function skillLineKey(line) {
  const uri = /\bviking:\/\/\S+\/SKILL\.md\b/.exec(line);
  return uri ? uri[0] : line;
}

function parseSkillBlock(block) {
  const text = typeof block === 'string' ? block.trim() : '';
  if (!text) return [];
  const inner = text.startsWith(SKILL_OPEN) && text.endsWith(SKILL_CLOSE)
    ? text.slice(SKILL_OPEN.length, -SKILL_CLOSE.length).trim()
    : text;
  if (!inner) return [];
  return inner.split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !SKILL_NOTE.test(line))
    .map((line) => ({ key: skillLineKey(line), line }));
}

export function renderPreferences({ line, owner, sender, reference, clearSender }) {
  const blocks = [];
  if (owner) blocks.push(`<memory who="owner" type="preferences">\n${owner}\n</memory>`);
  if (sender) blocks.push(`<memory who="sender" type="preferences">\n${sender}\n</memory>`);
  if (!blocks.length && !reference && !clearSender) return '';
  let scope = 'standing preferences for this line';
  if (reference) scope = `same sender as ${reference}, reuse their sender preferences`;
  else if (clearSender) scope = 'no sender preferences for this line';
  return [`[daemon preferences ${line}: ${scope}]`, ...blocks].join('\n');
}

// Only the contiguous run of one authenticated sender. Reference the line
// with the full block, never another reference. Even an empty read (including
// a timeout) replaces the snapshot so a restored preference is sent again.
export function composeTurnInput(items, { seen = null, previous = null } = {}) {
  const reports = [];
  let preferences = previous;
  const lines = items.map((item) => {
    const current = item.preferences;
    let block = '';
    let owner = null;
    let sender = null;
    if (current) {
      const prior = preferences?.revision === current.revision ? preferences : null;
      if (current.owner !== prior?.owner) owner = current.owner;
      const reference = current.sender && current.senderKey && current.senderKey === prior?.senderKey
        && current.sender === prior.sender && prior.line;
      if (!reference) sender = current.sender;
      // A fresh batch can still see earlier senders in the transcript. Omit
      // the marker only when the previous binding was already known empty.
      const clearSender = !current.sender && (!preferences || Boolean(preferences.sender));
      block = renderPreferences({ line: current.line, owner, sender, reference, clearSender });
      preferences = { ...current, line: reference || current.line };
    } else if (preferences) {
      // Keep the sender boundary across notices, but drop the key and
      // reference so the next sender must supply a fresh binding.
      preferences = { owner: preferences.owner, sender: preferences.sender, revision: preferences.revision };
    }
    if (item.onAttached) reports.push(() => item.onAttached(Boolean(owner), Boolean(sender)));
    return [String(item.text), block, item.recall].filter(Boolean).join('\n');
  });
  const known = new Set(seen ?? []);
  const added = [];
  const addedKeys = [];
  const render = (entries) => `${SKILL_OPEN}\n${entries.join('\n')}\n${SKILL_CLOSE}`;
  for (const item of items) {
    for (const entry of parseSkillBlock(item.skills)) {
      if (known.has(entry.key)) continue;
      if (Buffer.byteLength(render([...added, entry.line]), 'utf8') > SKILL_TURN_MAX_BYTES) continue;
      known.add(entry.key);
      added.push(entry.line);
      addedKeys.push(entry.key);
    }
  }
  if (added.length) lines.push(render(added));
  return { text: lines.join('\n'), skillKeys: addedKeys, preferences, reports };
}

export function withTurnSkills(items, options = {}) {
  return composeTurnInput(items, options).text;
}

export function deliveryItem({ text, seq = null, receiptId, skills = null, preferences, recall, onAttached }) {
  const item = receiptId === null || receiptId === undefined
    ? { text, seq }
    : { text, seq, receiptId };
  if (preferences) item.preferences = preferences;
  if (recall) item.recall = recall;
  if (onAttached) item.onAttached = onAttached;
  return typeof skills === 'string' && skills.trim() ? { ...item, skills: skills.trim() } : item;
}

export function receiptIds(items) {
  return [...new Set(items
    .map((item) => item.receiptId)
    .filter((receiptId) => receiptId !== null && receiptId !== undefined))];
}

export function withReceiptIds(fields, ids) {
  return ids.length > 0 ? { ...fields, receiptIds: ids } : fields;
}

// What a CLI said about the model request a turn died on, as a runtime hands
// it to onTurnFailed (runtime/contract.mjs TurnFailure): the HTTP status the
// provider answered with and the provider's or the CLI's own error code, the
// code in one spelling (`rate_limit_error`, `usageLimitExceeded` ->
// RATE_LIMIT_ERROR, USAGE_LIMIT_EXCEEDED). null when the CLI named neither:
// the turn then failed on something that is not a model request, or on a CLI
// that only has words for it.
export function turnFailure({ status, code } = {}) {
  const failure = {};
  const number = Number(status);
  if (Number.isInteger(number) && number >= 100 && number <= 599) failure.status = number;
  const name = typeof code === 'string' ? code.trim() : '';
  if (name) failure.code = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  return Object.keys(failure).length ? failure : null;
}

// A driver hangs the TurnFailure on the error a turn ended with; this puts it
// into the callback's info.
export function withFailure(fields, error) {
  return error?.failure ? { ...fields, failure: error.failure } : fields;
}

// What interruptTurn() reports through onTurnAbandoned for the inputs no turn
// had started: the items as they were submitted, for the coordinator to hand
// on (runtime/contract.mjs).
export function unstartedInfo(items) {
  const inboundSeqs = [...new Set(items.map((item) => item.seq).filter((seq) => seq !== null && seq !== undefined))];
  return withReceiptIds({ inboundSeqs, unstarted: true, items: items.map(deliveryItem) }, receiptIds(items));
}
export function shortenId(id) {
  if (!id) return 'unknown';
  const match = /^([a-z]{1,4}_)(.+)$/.exec(id);
  if (match) return match[1] + match[2].slice(0, 8);
  return String(id).slice(0, 11);
}

export function isoMinute(ms) {
  return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

// Senders that are another bot or app: integrations, alerts, other agents.
export const BOT_SENDERS = new Set(['bot', 'app']);

// Lark names come from the chat roster, then from the event: the Lark
// Connector names a message's sender itself, and the Core gives an actor it
// did not name the name they last had (lark-message-events.mjs). Other
// connectors name the sender in the event itself.
// The name a line's `from=` shows for its sender, as the OV sync writes it
// (formatCognitionJournalLine): OV memory files a person's preferences under
// this name.
export function senderLabel(event) {
  return fromLabel(event.chatId, event.senderId, null, event.source, event.senderName);
}

function fromLabel(chatId, senderId, resolveName = null, source = 'lark', senderName = null) {
  if (source !== 'lark') return sanitizeMemberName(senderName) ?? shortenId(senderId);
  if (resolveName) {
    try {
      const resolved = resolveName(chatId, senderId);
      if (resolved) return resolved;
    } catch { /* fall through to the shared resolver / stub */ }
  }
  return lookupMemberName(chatId, senderId) ?? sanitizeMemberName(senderName) ?? shortenId(senderId);
}

// How a quoted message begins, as one tag value: no whitespace, brackets or
// `=`, so it can neither end the tag nor pass for another field.
const QUOTE_CHARS = 60;

function quoteTag(text) {
  const words = String(text ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029[\]=]/g, ' ').trim().split(/\s+/).join('_');
  const chars = [...words];
  return chars.length > QUOTE_CHARS ? `${chars.slice(0, QUOTE_CHARS).join('')}…` : words;
}

// `thread=` carries the full thread id, escaped like message_id= and event=. It once
// showed only a prefix: models passed that prefix to list_thread_messages,
// which rejects it, and threads sharing a prefix looked like one thread.
export function chatTag(chatId, threadId) {
  const chat = chatId || 'unknown';
  return threadId ? `${chat} thread=${metadataTag(threadId)}` : chat;
}

// A missing observation does not change the audience. Threads share the
// latest explicit boolean for their group, scoped to one connector and tenant.
export function groupExternal(db, seq) {
  const row = db.prepare(`SELECT json_extract(e.event_json, '$.conversation.external') AS external
    FROM connector_events origin JOIN connector_events e
      ON e.connector_instance = origin.connector_instance AND e.tenant_key IS origin.tenant_key
      AND e.chat_id = origin.chat_id
    WHERE origin.seq = ? AND e.kind = 'message.created'
      AND json_type(e.event_json, '$.conversation.external') IN ('true', 'false')
    ORDER BY e.seq DESC LIMIT 1`).get(seq);
  return row && Boolean(row.external);
}

export function externalTag(value) {
  return typeof value === 'boolean' ? ` external=${value}` : '';
}

// Conversation kinds come from Connector metadata, never message text or ID prefixes.
// Omit missing or unsupported kinds rather than assigning a private-chat default.
export function chatTypeTag(value) {
  return ['p2p', 'group', 'doc_comment'].includes(value) ? ` chat_type=${value}` : '';
}

export function oneLine(text) {
  return String(text ?? '')
    .replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ⏎ ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
}

// Whom a message's @mentions call, by id against the bot's own id on that
// Connector: 'me', 'other' or 'mixed' (the bot and someone else). null when
// nothing is mentioned or the bot's id is unknown, never a guess from names.
export function mentionTarget(mentions, selfId) {
  if (!Array.isArray(mentions) || mentions.length === 0) return null;
  if (typeof selfId !== 'string' || !selfId) return null;
  const me = mentions.some((mention) => mention?.id === selfId);
  const other = mentions.some((mention) => mention?.id !== selfId);
  if (me && other) return 'mixed';
  return me ? 'me' : 'other';
}

const MENTION_TARGETS = new Set(['me', 'other', 'mixed']);

function withMentionNames(content, mentions) {
  for (const mention of mentions ?? []) {
    if (typeof mention?.key !== 'string' || !mention.key) continue;
    const label = oneLine(mention.name).trim() || shortenId(mention.id);
    content = content.split(mention.key).join(`@${label}`);
  }
  return content;
}

function renderInboundContent(message) {
  return oneLine(withMentionNames(eventContent(message), message.mentions));
}

export function larkEditNotice(message) {
  return message.kind === 'message.edited' || message.kind === 'message.task_edited'
    ? `[Lark edit of message_id=${metadataTag(message.messageId)}. Use this full text in place of earlier versions.]` : '';
}

// What a quoted inbound message says, for quote=: @names as on its own line,
// but an attachment as just its kind ([image]), since a cut-off attachment id
// would only crowd out the words. quoteTag flattens newlines itself.
function quotedContent(message) {
  const content = [message.title, message.content,
    ...(message.attachments ?? []).map((item) => `[${item.type || 'attachment'}]`),
  ].filter(Boolean).join('\n');
  return withMentionNames(content, message.mentions);
}

export function formatInboundLine(message, resolveName = null, authenticated = {}) {
  if (message.kind && (!message.kind.startsWith('message.') || !message.chatId || !message.messageId)) {
    return formatEventLine(message);
  }
  const idleForMs = Number(authenticated?.idleForMs);
  const idleTag = Number.isFinite(idleForMs) && idleForMs >= 0
    ? ` idle=${Math.max(1, Math.floor(idleForMs / 1_000))}s`
    : '';
  // A one-time reminder: the last turn ended without a decision on this line.
  const undecidedTag = authenticated?.undecided ? ' undecided=1' : '';
  // The sender is the owner this connector reported at check.
  const ownerTag = authenticated?.owner ? ' owner=1' : '';
  const ownerMentionTag = authenticated?.ownerMention ? ' owner_mentioned=1' : '';
  const replyTo = authenticated?.replyTo;
  // A quoted message Core has stored shows how it begins, whoever wrote it. One
  // Core never saw shows its full id, escaped like message_id=, so the model can match
  // it against message_id= in history or pass it to a tool (a prefix could do neither).
  const quote = replyTo?.kind === 'me' || replyTo?.kind === 'user' ? quoteTag(replyTo.text) : '';
  const replyTag = replyTo
    ? ` reply_to=${replyTo.kind === 'me'
      ? 'me'
      : replyTo.kind === 'user'
        ? fromLabel(replyTo.chatId ?? message.chatId, replyTo.senderId, resolveName, message.source, replyTo.senderName)
        : metadataTag(replyTo.id ?? 'unknown')}${replyToUserIdTag(message.source, replyTo)}${quote ? ` quote=${quote}` : ''}`
    : '';
  const bots = authenticated?.botsSinceHuman;
  const botsTag = Number.isSafeInteger(bots) && bots > 0 ? ` bots_since_human=${bots}` : '';
  const mentionTag = MENTION_TARGETS.has(authenticated?.mention) ? ` mention=${authenticated.mention}` : '';
  const line = `[chat=${chatTag(metadataTag(message.chatId), message.threadId)}${externalTag(message.external)} source=${message.source || 'lark'}${chatTypeTag(message.chatType)}`
    + (message.connectorInstance && message.connectorInstance !== message.source ? ` instance=${metadataTag(message.connectorInstance)}` : '')
    + ` message_id=${metadataTag(message.messageId)} event=${metadataTag(message.eventId)}`
    + (message.messageType === 'card_action' ? ` card=${message.parentId}` : '')
    + (['recall', 'reaction'].includes(message.messageType) ? ` target=${metadataTag(message.parentId)}` : '')
    + ` time=${isoMinute(message.createTimeMs)} from=${fromLabel(message.chatId, message.senderId, resolveName, message.source, message.senderName)}`
    + `${userIdTag(message.source, message.senderType, message.senderId)}${ownerTag}`
    + `${BOT_SENDERS.has(message.senderType) ? ' sender=bot' : ''}${botsTag}${replyTag}${mentionTag}${ownerMentionTag}${mentionedUserIdsTag(message)}`
    + `${idleTag}${undecidedTag}] ${renderInboundContent(message)}`;
  const edit = larkEditNotice(message);
  return edit ? `${edit} ${line}` : line;
}

// `[daemon context …]` after a group line: the lines of its chat, or of its
// thread (with the message that opened the thread while the thread is short),
// that came since the model last had an input from that scope, oldest first.
// Lines the daemon kept as context without waking the model are among them. A
// continuous session holds a chat's lines among those of every other chat;
// here they sit next to the line they lead up to, so whom it answers can be
// read off them. They are history, not inputs: no event= to decide on, but a
// message_id= to reply or react to (a held line is shown nowhere else), and each one
// clipped. On returning to a scope, pad sparse increments with older lines.
const CONTEXT_MAX = 20;
const CONTEXT_IDLE_MS = 30 * 60_000;
const CONTEXT_COLD_MIN = 5;
const CONTEXT_RETURN_MIN = 2;
const CONTEXT_CHARS = 200;
const NOT_SAID = new Set(['reaction', 'recall', 'card_action']);

// How many lines a scope's block shows at least. One per harness, in delivery order.
export class ContextPadding {
  recent = new Map();
  previous = null;

  reset() {
    this.recent.clear();
    this.previous = null;
  }

  next(scope, reliableCompactionEvents, now = Date.now()) {
    // Refresh insertion order so expiry only scans the oldest entries.
    for (const [key, at] of this.recent) {
      if (now - at < CONTEXT_IDLE_MS) break;
      this.recent.delete(key);
    }
    const active = this.recent.delete(scope);
    const continuous = this.previous === scope;
    this.recent.set(scope, now);
    this.previous = scope;
    if (!active) return CONTEXT_COLD_MIN;
    return continuous && reliableCompactionEvents ? 0 : CONTEXT_RETURN_MIN;
  }
}

export function scopeContext(store, event, inboundSeq, options = {}) {
  if (event.chatType !== 'group' || !event.chatId) {
    if (options.padding) options.padding.previous = event.scopeKey;
    return '';
  }
  const batch = (options.batch ?? [{ seq: inboundSeq, messageType: event.messageType }])
    .filter((input) => !NOT_SAID.has(input.messageType));
  if (batch.length === 0) return '';
  // Context only helps: a failure to read it never holds up the line.
  try {
    return contextBlock(store, event, inboundSeq, { ...options, batch });
  } catch {
    return '';
  }
}

function contextBlock(store, event, inboundSeq, {
  isOwner = () => false, canList = false, config = null, batch, padding = null, reliableCompactionEvents = false,
}) {
  const threadId = event.threadId ?? null;
  const { rows, total } = store.catchUp({
    scopeKey: event.scopeKey, chatId: event.chatId, threadId, inboundSeq, limit: CONTEXT_MAX,
    batch: batch.map((input) => input.seq),
    min: padding?.next(event.scopeKey, reliableCompactionEvents) ?? CONTEXT_COLD_MIN,
  });
  let lines = rows.map((item) => contextLine(store, item, isOwner));
  if (threadId && rows.length < CONTEXT_COLD_MIN && event.threadRootId) {
    const root = store.journalMessage(event.chatId, event.threadRootId);
    if (root) lines = [contextLine(store, root, isOwner), ...lines];
  }
  if (lines.length === 0) return '';
  const label = event.messageId ? `message_id=${event.messageId}` : `event=${event.eventId}`;
  const scope = threadId ? 'thread' : 'chat';
  const historyTool = isCompactTools(config)
    ? (threadId ? 'messages(action="thread")' : 'messages(action="chat")')
    : (threadId ? 'list_thread_messages' : 'list_chat_messages');
  const header = total > rows.length
    ? `the last ${lines.length} of the ${total} lines in this ${scope} since your last input from it, oldest first`
      + (canList ? `; ${historyTool} reads the earlier ones` : '')
    : `the last ${lines.length} lines before ${batch.length > 1 ? 'the end of this batch' : 'it'} in this ${scope}, oldest first`;
  return [`[daemon context ${label}: ${header}]`, ...lines].join('\n');
}

function clipped(text) {
  const chars = [...oneLine(text).trim()];
  return chars.length > CONTEXT_CHARS ? `${chars.slice(0, CONTEXT_CHARS).join('')}…` : chars.join('');
}

// null means review is inapplicable. An eligible @ still gets a marker in
// the input when there is no follow-up yet. Bind the acknowledgment to the
// @ and the full visible set, since an earlier line may be recalled.
export function ownerFollowup(store, event, ownerId, mention) {
  if (!ownerId || event.chatType !== 'group' || event.kind !== 'message.created'
    || mention === 'me' || mention === 'mixed' || event.senderId === ownerId
    || !event.mentions.some((m) => m.id === ownerId)) return null;
  const rows = store.ownerFollowups(event.scopeKey, event.seq, ownerId);
  if (!rows.length) return { text: '', update: null };
  const update = opaqueRef(JSON.stringify([event.scopeKey, event.seq, rows.map((row) => row.seq)]));
  const lines = rows.map((row) => {
    const reply = row.parentId ? ` reply_to=${metadataTag(row.parentId)}` : '';
    return `- ${isoMinute(row.createTimeMs)} owner=1${reply}: ${clipped(quotedContent(row))}`;
  });
  const text = [`[daemon context after message_id=${metadataTag(event.messageId)} owner_update=${update}: recent owner messages, context only]`, ...lines].join('\n');
  return { text, update };
}

function contextLine(store, item, isOwner) {
  const time = isoMinute(item.atMs);
  if (item.kind === 'outbound') return `- ${time} from=me: ${clipped(item.text)}`;
  let message = null;
  try {
    message = item.metadata?.event ? normalizeEvent(item.metadata.event) : null;
  } catch { /* an older row: its text and sender still do */ }
  if (!message) {
    const userId = item.actor === 'unknown' ? '' : userIdTag(item.metadata?.source, item.metadata?.event?.actor?.type, item.actor);
    return `- ${time} from=${fromLabel(item.chatId, item.actor)}${userId}: ${clipped(item.text)}`;
  }
  const replyTo = resolveReplyTarget(store, message);
  const replyTag = replyTo?.kind === 'me'
    ? ' reply_to=me'
    : replyTo?.kind === 'user'
      ? ` reply_to=${fromLabel(replyTo.chatId ?? message.chatId, replyTo.senderId, null, message.source, replyTo.senderName)}`
        + replyToUserIdTag(message.source, replyTo)
      : '';
  return `- ${time} from=${fromLabel(message.chatId, message.senderId, null, message.source, message.senderName)}`
    + `${userIdTag(message.source, message.senderType, message.senderId)}${isOwner(message) ? ' owner=1' : ''}${BOT_SENDERS.has(message.senderType) ? ' sender=bot' : ''}${replyTag}`
    + `${message.messageId ? ` message_id=${metadataTag(message.messageId)}` : ''}`
    + `: ${clipped(quotedContent(message))}`;
}

// A quote-reply's target, resolved from local history: 'me' when the sender
// quoted one of the bot's own messages (a strong addressing signal), 'user'
// with that message's text when it quoted a stored inbound message. Plain
// thread membership (parent == thread root) is not a quote and stays untagged.
// A recall's or reaction's parent is the message acted on, not a quote: a
// recall gets no tag (the withdrawn text must not come back as quote=), and a
// reaction keeps whose message it was but not someone else's text. A card
// click always answers the agent's own card.
export function resolveReplyTarget(store, message) {
  if (message.messageType === 'card_action') return { kind: 'me' };
  if (message.messageType === 'recall') return null;
  const parentId = message.parentId;
  if (!parentId || parentId === message.messageId) return null;
  if (message.threadRootId && parentId === message.threadRootId) return null;
  const author = store.resolveMessageAuthor?.(parentId, message.connectorInstance ?? message.source ?? 'lark');
  if (author?.kind === 'user') {
    // Without the text the model could not tell which of someone's messages
    // was quoted.
    const { message: quoted, ...user } = author;
    // A bot's message is quoted like anyone's, but its id is not a person's.
    if (BOT_SENDERS.has(quoted?.senderType)) user.senderType = quoted.senderType;
    return quoted && message.messageType !== 'reaction' ? { ...user, text: quotedContent(quoted) } : user;
  }
  return author ?? { kind: 'unknown', id: parentId };
}
