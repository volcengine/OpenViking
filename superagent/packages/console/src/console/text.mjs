// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Message text as people read it: mentions by name, media and cards as a label.

import path from 'node:path';
import { clip, parseJson } from './instance.mjs';

// What an outbox row said, as people read it.
export function outboxText(payload) {
  const content = payload?.content;
  if (typeof content === 'string') return content;
  if (content?.text) return content.text;
  if (payload?.text) return payload.text;
  if (content?.type === 'file') return `[文件] ${path.basename(String(content.name ?? content.path ?? ''))}`.trim();
  if (content?.type === 'image') return '[图片]';
  if (content?.type === 'sticker') return '[表情]';
  if (content?.type === 'card') return `[卡片] ${content.title ?? content.card?.header?.title?.content ?? ''}`.trim();
  return '';
}

// Lark writes a mention as @_user_N in the text and its name beside it.
export function withMentions(text, mentionsJson) {
  const mentions = parseJson(mentionsJson ?? '[]', []);
  if (!Array.isArray(mentions) || !mentions.length) return text;
  return String(text ?? '').replace(/@_user_\d+/g, (key) => {
    const found = mentions.find((mention) => mention?.key === key);
    return found?.name ? `@${found.name}` : key;
  });
}

// A message as people would read it: mentions by name, media as a label.
const MEDIA_LABELS = {
  image: '[图片]', file: '[文件]', sticker: '[表情]', media: '[视频]', audio: '[语音]',
  merge_forward: '[合并转发]', share_chat: '[群名片]', share_user: '[个人名片]', video_chat: '[视频会议]',
  general_calendar: '[日程]', share_calendar_event: '[日程]', vote: '[投票]',
};
// A card arrives as its JSON: keep the words people see on it.
function cardText(content) {
  const card = parseJson(content, null);
  if (!card || typeof card !== 'object') return null;
  const words = [];
  const walk = (node, depth) => {
    if (depth > 12 || words.length > 60) return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'content' || key === 'text') && typeof value === 'string') words.push(value);
      else if (typeof value === 'object') walk(value, depth + 1);
    }
  };
  walk(card, 0);
  return words.join('\n').replace(/\[image image_key=[^\]]*\]/g, '[图片]').trim();
}

export function messageText(row, limit = 2_000) {
  if (row.message_type === 'interactive') {
    const content = String(row.content ?? '');
    const start = content.indexOf('{');
    const words = start >= 0 ? cardText(content.slice(start)) : null;
    if (words !== null) {
      const title = content.slice(0, start).replace(/\[图片\]|请升级至最新版本客户端，以查看内容/g, '').trim();
      return clip((['[卡片]', title].filter(Boolean).join(' ') + (words ? `\n${words}` : '')).replace(/\[image image_key=[^\]]*\]/g, '[图片]'), limit);
    }
  }
  const text = withMentions(row.content ?? '', row.mentions_json)
    .replace(/\[image image_key=[^\]]*\]/g, '[图片]')
    .replace(/\[(file|media|audio|sticker) [a-z_]+_key=[^\]]*\]/g, (_, kind) => MEDIA_LABELS[kind] ?? '[附件]');
  return clip(text.trim() || MEDIA_LABELS[row.message_type] || '', limit);
}

// Visible markers in a retained Router prompt, which can contain several IM messages.
export function inputMemoryMarkers(text) {
  if (typeof text !== 'string') return null;
  const preferences = /^\[daemon preferences (?:message_id|msg|event)=\S+: standing preferences for this line\]\r?\n<memory who="(?:owner|sender)" type="preferences">/m.test(text);
  const recall = /^\[daemon recall (?:message_id|msg|event)=\S+: OpenViking memory that may bear on this line\]\r?\n<memory (?:who="[^"\n]*" )?type="[^"\n]*" uri="/m.test(text);
  return preferences || recall ? { preferences, recall } : null;
}
