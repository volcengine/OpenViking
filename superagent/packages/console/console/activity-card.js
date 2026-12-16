// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Pure display helpers for Activity ("消息与决策") paired turn cards:
// strip raw connector attachment keys from default view into clean media badges,
// and parse inline/fenced code blocks safely without raw HTML injection.

const RAW_ATTACHMENT_RE = /\[(image|file|media|video|audio|sticker)\s+[a-z0-9_]+=[^\]]*\]/gi;
const PLAIN_ATTACHMENT_RE = /\[(图片|文件|视频|语音|表情)\]/g;

const KIND_MAP = {
  image: 'image',
  file: 'file',
  media: 'video',
  video: 'video',
  audio: 'audio',
  sticker: 'sticker',
  '图片': 'image',
  '文件': 'file',
  '视频': 'video',
  '语音': 'audio',
  '表情': 'sticker',
};

function addMedia(list, rawKind) {
  const kind = KIND_MAP[String(rawKind ?? '').toLowerCase()] ?? KIND_MAP[rawKind];
  if (!kind) return;
  const existing = list.find((item) => item.kind === kind);
  if (existing) existing.count += 1;
  else list.push({ kind, count: 1 });
}

/**
 * Extract clean attachment pills from an inbound message and strip raw
 * connector keys (e.g. `[image image_key=img_v3_...]`) from the default view.
 * Full raw text remains untouched on the round object for the inspection drawer.
 */
export function parseInboundContent(rawText, messageType = '') {
  const source = String(rawText ?? '');
  const media = [];
  let cleaned = source.replace(RAW_ATTACHMENT_RE, (_, kind) => {
    addMedia(media, kind);
    return ' ';
  });
  cleaned = cleaned.replace(PLAIN_ATTACHMENT_RE, (_, zhKind) => {
    addMedia(media, zhKind);
    return ' ';
  });
  cleaned = cleaned
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!media.length && !cleaned && messageType) {
    addMedia(media, messageType);
  }
  return { media, text: cleaned };
}

/**
 * Split inline backtick spans from plain text.
 */
export function splitInlineCode(text) {
  const value = String(text ?? '');
  const segments = [];
  const pattern = /`([^`\n]+)`/g;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    const idx = match.index;
    if (idx > last) segments.push({ type: 'text', value: value.slice(last, idx) });
    segments.push({ type: 'code', value: match[1] });
    last = idx + match[0].length;
  }
  if (last < value.length) segments.push({ type: 'text', value: value.slice(last) });
  return segments.length ? segments : [{ type: 'text', value }];
}

/**
 * Split a reply into text, inline code, and fenced code blocks.
 * Gracefully handles unterminated fences (e.g. when clipped by preview folding).
 */
export function splitReplySegments(text) {
  const value = String(text ?? '');
  if (!value) return [];
  const blocks = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)(?:\r?\n```[ \t]*(?=\r?\n|$)|$)/g;
  let last = 0;
  for (const match of value.matchAll(fenceRe)) {
    const idx = match.index;
    const before = value.slice(last, idx).replace(/^\n+|\n+$/g, (m) => (last === 0 ? '' : '\n'));
    if (before.trim()) {
      blocks.push({ type: 'prose', segments: splitInlineCode(before.trim()) });
    }
    const code = match[2].replace(/\r\n/g, '\n').replace(/\n+$/, '');
    blocks.push({ type: 'fence', lang: match[1] || '', value: code });
    last = idx + match[0].length;
  }
  const tail = value.slice(last);
  if (tail.trim() || !blocks.length) {
    const trimmed = blocks.length ? tail.replace(/^\r?\n+/, '') : value;
    if (trimmed) blocks.push({ type: 'prose', segments: splitInlineCode(trimmed) });
  }
  return blocks;
}

/**
 * Compute folded preview text for long replies without leaving an orphan fence header.
 */
export function clipPreviewText(text, limit = 480, maxLines = 8) {
  const source = String(text ?? '');
  const head = source.split('\n').slice(0, maxLines).join('\n');
  let short = head.length > limit ? head.slice(0, limit) : head;
  if (short === source) return { clipped: false, text: source };
  // Avoid cutting right after an opening ```lang line with zero code body inside.
  short = short.replace(/\r?\n```[a-zA-Z0-9_+-]*[ \t]*$/, '').trimEnd();
  return { clipped: true, text: short };
}
