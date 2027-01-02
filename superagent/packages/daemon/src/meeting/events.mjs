// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { larkTimestampMs } from '../lark-time.mjs';
import { createHash } from 'node:crypto';

export const MEETING_EVENT_TYPES = Object.freeze([
  'vc.bot.meeting_invited_v1',
  'vc.bot.meeting_activity_v1',
  'vc.bot.meeting_ended_v1',
]);

const MEETING_EVENT_SET = new Set(MEETING_EVENT_TYPES);
const MEETING_ENDED_ERROR_CODES = new Set([20001, 122001, 120004, 10005]);
const MEETING_ENDED_ERROR_RE = /(?:failed\s*\(|code[":=\s]+)(20001|122001|120004|10005)\b|\bMEETING_END(?:ED)?\b/i;
const NON_CHAT_ACTIVITY_KEYS = [
  'transcript_received_items', 'transcript_items',
  'magic_share_started_items', 'share_started_items',
  'magic_share_ended_items', 'share_ended_items',
  'document_context_changed_items',
];

function userIdString(value) {
  if (typeof value === 'string') return value.trim() || null;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return textValue(value.open_id ?? value.openId ?? value.id ?? value.user_id ?? value.userId);
  }
  return null;
}

export function isMeetingEndedError(error) {
  if (!error) return false;
  const code = Number(error?.code ?? error?.error?.code);
  if (MEETING_ENDED_ERROR_CODES.has(code)) return true;
  return MEETING_ENDED_ERROR_RE.test(String(error));
}

export function hasMeetingEndedLeaveReason(payload, activityType = '') {
  const items = arraysNamed(payload, new Set(['participant_left_items']));
  if (!items.length && /participant_left/i.test(String(activityType))) items.push(payload);
  return items.some((item) => textValue(namedValue(item, new Set(['leave_reason', 'leaveReason']))) === '2');
}

function isOwnChatItem(item, payload, { selfId = null } = {}) {
  const explicit = item?.operator ?? item?.sender ?? item?.participant ?? item?.user ?? null;
  const actor = explicit
    ?? (Array.isArray(payload?.actors) && payload.actors.length === 1 ? payload.actors[0] : null);
  if (!actor || typeof actor !== 'object') return false;
  const senderId = userIdString(actor);
  const participantType = textValue(actor.participant_type ?? actor.participantType ?? actor.role)?.toLowerCase();
  const isBot = Number(actor.user_type ?? actor.userType) === 10 || participantType === 'bot';
  if (selfId && senderId) return senderId === selfId;
  return isBot;
}

export function isOwnChatPayload(payload, identity = {}) {
  const chatItems = arraysNamed(payload, new Set(['chat_received_items', 'chat_items']));
  if (!chatItems.length) return false;
  if (arraysNamed(payload, new Set(NON_CHAT_ACTIVITY_KEYS)).length > 0) return false;
  return chatItems.every((item) => isOwnChatItem(item, payload, identity));
}

export function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function namedValue(value, names, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return null;
  for (const [key, child] of Object.entries(value)) {
    if (names.has(key) && child !== undefined && child !== null && child !== '') return child;
  }
  for (const child of Object.values(value)) {
    const found = namedValue(child, names, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

export function textValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return null;
}

export function eventTypeOf(input) {
  return textValue(input?.header?.event_type ?? input?.event_type
    ?? input?.data?.event_type ?? input?.data?.event?.event_type ?? input?.type);
}

export function isMeetingEvent(input) {
  return MEETING_EVENT_SET.has(eventTypeOf(input));
}

export function normalizeMeetingEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('meeting event must be a JSON object');
  }
  const header = object(input.header ?? input.data?.header);
  const event = object(input.event ?? input.data?.event ?? input.data ?? input);
  const eventType = eventTypeOf(input);
  if (!MEETING_EVENT_SET.has(eventType)) throw new Error(`unsupported meeting event type: ${eventType ?? 'missing'}`);
  const eventId = textValue(header.event_id ?? input.event_id)
    ?? createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const activityItems = Array.isArray(event.meeting_activity_items)
    ? event.meeting_activity_items
    : Array.isArray(event.meeting_actitivty_items) ? event.meeting_actitivty_items : [];
  const primaryActivity = object(activityItems[0]);
  const meeting = object(namedValue(primaryActivity, new Set(['meeting']))
    ?? namedValue(event, new Set(['meeting'])));
  const meetingId = textValue(namedValue(event, new Set(['meeting_id', 'meetingId'])) ?? meeting.id);
  const meetingNumber = textValue(namedValue(event, new Set([
    'meeting_no', 'meeting_number', 'meetingNo', 'meetingNumber',
  ])));
  const callId = textValue(namedValue(event, new Set(['call_id', 'callId'])));
  const activityType = textValue(namedValue(primaryActivity, new Set([
    'activity_event_type', 'activity_type', 'activityEventType', 'event_type',
  ])) ?? namedValue(event, new Set([
    'activity_event_type', 'activity_type', 'activityEventType', 'event_type',
  ]))) ?? eventType;
  const sequenceRaw = namedValue(primaryActivity, new Set(['event_seq', 'activity_seq', 'sequence']))
    ?? namedValue(event, new Set(['event_seq', 'activity_seq', 'sequence']));
  const sequence = Number.parseInt(String(sequenceRaw ?? ''), 10);
  return {
    eventType,
    eventId,
    tenantKey: textValue(header.tenant_key ?? input.tenant_key),
    createTimeMs: larkTimestampMs(header.create_time ?? input.create_time ?? input.timestamp),
    meetingId,
    meetingNumber,
    callId,
    activityType,
    sequence: Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null,
    pageToken: textValue(namedValue(event, new Set(['page_token', 'pageToken']))),
    recoveryRequested: namedValue(event, new Set(['need_recovery', 'recovery_required', 'has_more'])) === true,
    activityItems,
    raw: input,
  };
}

export function arraysNamed(value, names, output = [], depth = 0) {
  if (depth > 10 || !value || typeof value !== 'object') return output;
  for (const [key, child] of Object.entries(value)) {
    if (names.has(key) && Array.isArray(child)) output.push(...child);
    else arraysNamed(child, names, output, depth + 1);
  }
  return output;
}

export function firstText(value, names) {
  return textValue(namedValue(value, new Set(names)));
}

function cleanLine(value) {
  return String(value ?? '').replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ⏎ ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

function actorLabel(value, fallback = 'unknown') {
  return firstText(value, [
    'speaker_name', 'participant_name', 'display_name', 'user_name', 'label', 'name',
  ]) ?? fallback;
}

export function meetingContextLines(payload, activityType = 'meeting_activity') {
  const transcriptItems = arraysNamed(payload, new Set(['transcript_received_items', 'transcript_items']));
  const chatItems = arraysNamed(payload, new Set(['chat_received_items', 'chat_items']));
  const shareItems = arraysNamed(payload, new Set(['magic_share_started_items', 'share_started_items']));
  const outerActor = actorLabel(payload);
  const lines = [];
  for (const item of transcriptItems) {
    const content = firstText(item, ['content', 'text', 'transcript', 'sentence']);
    if (content) lines.push(`[transcript] ${actorLabel(item, outerActor)}: ${cleanLine(content)}`);
  }
  for (const item of chatItems) {
    const content = firstText(item, ['content', 'text', 'message']);
    if (content) lines.push(`[meeting chat] ${actorLabel(item, outerActor)}: ${cleanLine(content)}`);
  }
  for (const item of shareItems) {
    const title = firstText(item, ['title', 'name']) ?? 'shared content';
    lines.push(`[meeting share] ${actorLabel(item, outerActor)} shared ${cleanLine(title)}`);
  }
  for (const [key, label] of [
    ['participant_joined_items', 'joined'], ['participant_left_items', 'left'],
    ['magic_share_ended_items', 'stopped sharing'], ['share_ended_items', 'stopped sharing'],
    ['document_context_changed_items', 'document focus'],
  ]) {
    const items = arraysNamed(payload, new Set([key]));
    if (!items.length && String(activityType).toLowerCase() === key.slice(0, -6)) items.push(payload);
    for (const item of items) {
      const detail = ['share_id', 'document_id', 'comment_id', 'chapter_id', 'element_id', 'title', 'change_type', 'leave_reason']
        .map(name => [name, firstText(item, [name])]).filter(([, value]) => value)
        .map(([name, value]) => name + '=' + cleanLine(value)).join(' ');
      lines.push(('[meeting ' + label + '] ' + cleanLine(actorLabel(item, outerActor)) + ' ' + detail).trim());
    }
  }
  if (lines.length === 0 && /transcript/i.test(String(activityType))) {
    const content = firstText(payload, ['content', 'text', 'transcript', 'sentence']);
    if (content) lines.push(`[transcript] ${outerActor}: ${cleanLine(content)}`);
  }
  if (lines.length === 0) lines.push(`[meeting activity] ${cleanLine(activityType)}`);
  return lines;
}

function validClosedTimestamp(value) {
  const source = String(value ?? '').trim();
  if (!source) return false;
  if (/^\d+$/.test(source)) return Number.parseInt(source, 10) > 0;
  return Number.isFinite(Date.parse(source));
}

export function meetingActivityDebounceMs(
  payload,
  activityType = 'meeting_activity',
  { stableMs = 1_000, unstableMs = 3_000 } = {},
) {
  const transcripts = arraysNamed(payload, new Set(['transcript_received_items', 'transcript_items']));
  if (transcripts.length > 0 || /transcript/i.test(String(activityType))) {
    const closed = transcripts.length > 0 && transcripts.every((item) => validClosedTimestamp(
      namedValue(item, new Set(['end_time_ms', 'endTimeMs', 'end_time', 'endTime'])),
    ));
    return closed ? stableMs : unstableMs;
  }
  return stableMs;
}

function semanticIdentity(payload, activityType) {
  const groups = [
    ['transcript', ['transcript_received_items', 'transcript_items'], ['sentence_id', 'sentenceId'], ['content', 'text', 'transcript', 'sentence']],
    ['chat', ['chat_received_items', 'chat_items'], ['message_id', 'messageId'], ['content', 'text', 'message']],
    ['share_started', ['magic_share_started_items', 'share_started_items'], ['share_id', 'shareId'], ['title', 'name', 'url']],
    ['share_ended', ['magic_share_ended_items', 'share_ended_items'], ['share_id', 'shareId'], ['title', 'name', 'url']],
    ['participant_joined', ['participant_joined_items'], ['id'], ['user_name', 'name']],
    ['participant_left', ['participant_left_items'], ['id'], ['user_name', 'name']],
  ];
  const values = [];
  for (const [kind, keys, idKeys, contentKeys] of groups) {
    for (const item of arraysNamed(payload, new Set(keys))) {
      values.push({
        kind,
        id: firstText(item, idKeys),
        content: cleanLine(firstText(item, contentKeys) ?? ''),
      });
    }
  }
  return values.length > 0 ? values : [{ kind: String(activityType), content: cleanLine(meetingContextLines(payload, activityType).join('\n')) }];
}

export function meetingEventFingerprint(payload, activityType = 'meeting_activity') {
  return createHash('sha256').update(JSON.stringify(semanticIdentity(payload, activityType))).digest('hex');
}

export function semanticFragments(item, meetingId, activityType, fallbackAtMs) {
  const specs = [
    { kind: 'transcript', keys: ['transcript_received_items', 'transcript_items'], outputKey: 'transcript_received_items', idKeys: ['sentence_id', 'sentenceId'], timeKeys: ['end_time_ms', 'start_time_ms'] },
    { kind: 'chat', keys: ['chat_received_items', 'chat_items'], outputKey: 'chat_received_items', idKeys: ['message_id', 'messageId'], timeKeys: ['send_time', 'time'] },
    { kind: 'share_started', keys: ['magic_share_started_items', 'share_started_items'], outputKey: 'magic_share_started_items', idKeys: ['share_id', 'shareId'], timeKeys: ['time'] },
    { kind: 'document', keys: ['document_context_changed_items'], outputKey: 'document_context_changed_items', idKeys: ['event_id'], timeKeys: ['time', 'event_time'] },
    { kind: 'share_ended', keys: ['magic_share_ended_items', 'share_ended_items'], outputKey: 'magic_share_ended_items', idKeys: ['share_id', 'shareId'], timeKeys: ['time'] },
    { kind: 'participant_joined', keys: ['participant_joined_items'], outputKey: 'participant_joined_items', idKeys: ['join_time'], timeKeys: ['join_time'] },
    { kind: 'participant_left', keys: ['participant_left_items'], outputKey: 'participant_left_items', idKeys: ['leave_time'], timeKeys: ['leave_time'] },
  ];
  const fragments = [];
  for (const spec of specs) {
    for (const child of arraysNamed(item, new Set(spec.keys))) {
      const providerId = firstText(child, spec.idKeys);
      const participantId = spec.kind.startsWith('participant_') ? firstText(child, ['id']) : null;
      const stableId = participantId && providerId ? `${participantId}:${providerId}`
        : providerId ?? createHash('sha256').update(JSON.stringify(child)).digest('hex');
      const key = createHash('sha256').update(`${meetingId}\0${spec.kind}\0${stableId}`).digest('hex');
      fragments.push({
        kind: spec.kind,
        eventKey: `meeting:${key}`,
        occurredAtMs: larkTimestampMs(namedValue(child, new Set(spec.timeKeys)), fallbackAtMs),
        payload: {
          activity_event_type: activityType,
          ...(Array.isArray(item.actors) ? { actors: item.actors } : {}),
          [spec.outputKey]: [child],
        },
      });
    }
  }
  if (fragments.length > 0) return fragments;
  const digest = createHash('sha256').update(`${meetingId}\0${activityType}\0${JSON.stringify(item)}`).digest('hex');
  return [{
    kind: 'activity',
    eventKey: `meeting:${digest}`,
    occurredAtMs: fallbackAtMs,
    payload: item,
  }];
}

export function joinMeetingFrom(value) {
  const meeting = value?.data?.meeting ?? value?.meeting ?? value?.data?.data?.meeting;
  return {
    meetingId: textValue(meeting?.id ?? meeting?.meeting_id ?? namedValue(value, new Set(['meeting_id', 'meetingId']))),
    meetingNumber: textValue(meeting?.meeting_no ?? meeting?.meeting_number),
  };
}

export function pullEnvelope(value) {
  const data = value?.data?.data ?? value?.data ?? value ?? {};
  return {
    events: Array.isArray(data.events) ? data.events : Array.isArray(data.items) ? data.items : [],
    pageToken: textValue(data.page_token ?? data.pageToken ?? value?.page_token),
    hasMore: Boolean(data.has_more ?? data.hasMore),
  };
}
