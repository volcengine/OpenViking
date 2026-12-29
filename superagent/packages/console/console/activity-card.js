// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Pure display helpers for Activity ("消息与决策") paired turn cards:
// strip raw connector attachment keys from default view into clean media badges,
// and parse inline/fenced code blocks safely without raw HTML injection.

const ATTACHMENT_RE = /\[(?:(image|file|media|video|audio|sticker)\s+[a-z0-9_]+=[^\]]*|attachment\s+([^\]]+)|(image|file|video|audio|voice)\s+attachment(?:\s+[^\]]*)?|(图片|文件|视频|语音|表情|image|file|video|audio|sticker|voice message))\]/gi;

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,})([^`]*)$/;
const FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,})[ \t]*$/;

const KIND_MAP = {
  image: 'image',
  file: 'file',
  media: 'video',
  video: 'video',
  audio: 'audio',
  voice: 'audio',
  'voice message': 'audio',
  sticker: 'sticker',
  '图片': 'image',
  '文件': 'file',
  '视频': 'video',
  '语音': 'audio',
  '表情': 'sticker',
};

function addMedia(list, rawKind) {
  const normalized = String(rawKind ?? '').trim().toLowerCase();
  const kind = KIND_MAP[normalized] ?? KIND_MAP[rawKind];
  if (!kind) return;
  const existing = list.find((item) => item.kind === kind);
  if (existing) existing.count += 1;
  else list.push({ kind, count: 1 });
}

function classifyGenericAttachment(attrs) {
  const typeMatch = /(?:^|\s)type=([a-z0-9_/-]+)/i.exec(attrs);
  const rawType = typeMatch?.[1]?.split('/')[0]?.toLowerCase() ?? '';
  return KIND_MAP[rawType] ?? 'file';
}

function stripLineMarkers(line, media) {
  let matched = false;
  let out = '';
  let last = 0;
  for (const match of line.matchAll(ATTACHMENT_RE)) {
    matched = true;
    const [, kvKind, genericAttrs, weixinKind, plainKind] = match;
    if (kvKind) addMedia(media, kvKind);
    else if (genericAttrs != null) addMedia(media, classifyGenericAttachment(genericAttrs));
    else if (weixinKind) addMedia(media, weixinKind);
    else if (plainKind) addMedia(media, plainKind);

    const before = line.slice(last, match.index);
    if (out && before && /^[ \t]*$/.test(before)) {
      // Collapse whitespace between adjacent stripped markers.
    } else if (before) {
      out += before;
    }
    last = match.index + match[0].length;
    // Keep at most one space when text appears on both sides of a stripped marker.
    const rest = line.slice(last);
    if (out && !/[ \t]$/.test(out) && rest && !/^[ \t]/.test(rest)) {
      out += ' ';
    } else if (!out) {
      const leadSpace = /^[ \t]+/.exec(rest);
      if (leadSpace) last += leadSpace[0].length;
    }
  }
  if (!matched) return { matched: false, line };
  out += line.slice(last);
  // Trim whitespace adjacent to removed markers on this modified line.
  out = out.replace(/[ \t]{2,}/g, ' ').trim();
  return { matched: true, line: out };
}

/**
 * Extract clean attachment pills from an inbound message and strip raw
 * connector keys (e.g. `[image image_key=img_v3_...]`, `[attachment type=... id=...]`,
 * `[image attachment]`) from the default view without flattening indentation
 * on unrelated plain text lines.
 * Full raw text remains untouched on the round object for the inspection drawer.
 */
export function parseInboundContent(rawText, messageType = '') {
  const source = String(rawText ?? '');
  const media = [];
  const lines = source.split('\n');
  const keptLines = [];
  let hadMarker = false;

  for (const rawLine of lines) {
    const { matched, line } = stripLineMarkers(rawLine, media);
    if (matched) {
      hadMarker = true;
      if (line) keptLines.push(line);
    } else {
      keptLines.push(rawLine);
    }
  }

  let cleaned;
  if (hadMarker) {
    cleaned = keptLines
      .join('\n')
      .replace(/^\n+|\n+$/g, '')
      .replace(/\n{3,}/g, '\n\n');
    if (!cleaned.trim()) cleaned = '';
  } else {
    cleaned = source.trim() ? source.replace(/^\n+|\n+$/g, '') : '';
  }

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

function trimBlankEdgeLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end).join('\n');
}

/**
 * Split a reply into text, inline code, and fenced code blocks using a
 * line-oriented CommonMark-style fence scanner.
 * Gracefully handles empty fences, non-alphanumeric info strings (e.g. `c#`,
 * `ts title="a.ts"`), mid-line backticks, and unterminated clipped fences.
 */
export function splitReplySegments(text) {
  const value = String(text ?? '');
  if (!value) return [];
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let proseLines = [];
  let inFence = false;
  let fenceLen = 0;
  let fenceLang = '';
  let fenceOpenLine = '';
  let codeLines = [];

  const flushProse = () => {
    if (!proseLines.length) return;
    const chunk = trimBlankEdgeLines(proseLines);
    proseLines = [];
    if (chunk) {
      blocks.push({ type: 'prose', segments: splitInlineCode(chunk) });
    }
  };

  for (const line of lines) {
    if (!inFence) {
      const open = FENCE_OPEN_RE.exec(line);
      if (open) {
        flushProse();
        inFence = true;
        fenceLen = open[1].length;
        fenceLang = open[2].trim().split(/\s+/)[0] || '';
        fenceOpenLine = line;
        codeLines = [];
      } else {
        proseLines.push(line);
      }
    } else {
      const close = FENCE_CLOSE_RE.exec(line);
      if (close && close[1].length >= fenceLen) {
        blocks.push({
          type: 'fence',
          lang: fenceLang,
          value: codeLines.join('\n').replace(/\n+$/, ''),
        });
        inFence = false;
        fenceLen = 0;
        fenceLang = '';
        fenceOpenLine = '';
        codeLines = [];
      } else {
        codeLines.push(line);
      }
    }
  }

  if (inFence) {
    if (codeLines.length) {
      blocks.push({
        type: 'fence',
        lang: fenceLang,
        value: codeLines.join('\n').replace(/\n+$/, ''),
      });
    } else {
      proseLines.push(fenceOpenLine);
    }
  }
  flushProse();

  if (!blocks.length) {
    return [{ type: 'prose', segments: splitInlineCode(value) }];
  }
  return blocks;
}

/**
 * Compute folded preview text for long replies without leaving an unclosed
 * orphan opening fence header on the trailing line.
 */
export function clipPreviewText(text, limit = 480, maxLines = 8) {
  const source = String(text ?? '');
  const head = source.split('\n').slice(0, maxLines).join('\n');
  let short = head.length > limit ? head.slice(0, limit) : head;
  if (short === source) return { clipped: false, text: source };

  // Trim trailing whitespace/newlines before scanning so a slice ending right
  // after "\n```lang\n" still recognizes the orphan opening fence line.
  short = short.trimEnd();
  const lines = short.replace(/\r\n?/g, '\n').split('\n');
  let inFence = false;
  let fenceLen = 0;
  let openedOnLast = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isLast = i === lines.length - 1;
    if (!inFence) {
      const open = FENCE_OPEN_RE.exec(line);
      if (open) {
        inFence = true;
        fenceLen = open[1].length;
        openedOnLast = isLast;
      }
    } else {
      const close = FENCE_CLOSE_RE.exec(line);
      if (close && close[1].length >= fenceLen) {
        inFence = false;
        fenceLen = 0;
      }
    }
  }

  if (openedOnLast && lines.length > 1) {
    const withoutOrphan = lines.slice(0, -1).join('\n').trimEnd();
    if (withoutOrphan) short = withoutOrphan;
  }
  return { clipped: true, text: short };
}

/**
 * Compute semantic chip tone for non-silent, non-reaction replies.
 */
export function resolveDeliveryTone(replies = []) {
  if (!Array.isArray(replies) || !replies.length) return null;
  if (replies.some((reply) => reply?.state === 'failed' || reply?.state === 'blocked')) return 'bad';
  if (replies.some((reply) => reply?.state === 'uncertain')) return 'warn';
  if (replies.some((reply) => reply?.state === 'queued')) return 'running';
  if (replies.every((reply) => reply?.state === 'sent')) return 'ok';
  return 'warn';
}

/**
 * Resolve semantic visual presentation (icon, badge tone, answer card tone,
 * bridge arrow tone, running motion flag, quiet/recessive flag, and status tag)
 * for an Activity ("消息与决策") paired turn card.
 */
export function resolveDecisionPresentation(round = {}) {
  const replies = Array.isArray(round.replies) ? round.replies : [];
  const tasks = Array.isArray(round.tasks) ? round.tasks : [];
  const said = replies.filter((reply) => !reply?.reaction && reply?.state !== 'silent');
  const deliveryTone = resolveDeliveryTone(said);
  const decision = round.decision ?? 'unrecorded';
  const hasTasks = tasks.length > 0 || decision === 'task';

  if (hasTasks) {
    const failedReply = deliveryTone === 'bad';
    return {
      kind: 'task',
      iconKind: 'dispatch',
      iconTone: 'task',
      answerTone: failedReply ? 'tone-bad' : 'tone-task',
      bridgeTone: failedReply ? 'tone-bad' : 'tone-task',
      isRunning: false,
      isQuiet: false,
      tagKind: 'task',
      tagTone: 'task',
      deliveryTone,
    };
  }

  if (decision === 'reply') {
    if (deliveryTone === 'bad') {
      return {
        kind: 'reply',
        iconKind: 'error',
        iconTone: 'bad',
        answerTone: 'tone-bad',
        bridgeTone: 'tone-bad',
        isRunning: false,
        isQuiet: false,
        tagKind: null,
        tagTone: null,
        deliveryTone,
      };
    }
    if (deliveryTone === 'warn') {
      return {
        kind: 'reply',
        iconKind: 'warn',
        iconTone: 'warn',
        answerTone: 'tone-warn',
        bridgeTone: 'tone-warn',
        isRunning: false,
        isQuiet: false,
        tagKind: null,
        tagTone: null,
        deliveryTone,
      };
    }
    if (deliveryTone === 'running') {
      return {
        kind: 'reply',
        iconKind: 'spinner',
        iconTone: 'running',
        answerTone: 'tone-running',
        bridgeTone: 'tone-running',
        isRunning: true,
        isQuiet: false,
        tagKind: null,
        tagTone: null,
        deliveryTone,
      };
    }
    const isExternal = said.some((reply) => reply?.action && reply.action !== 'message.reply');
    return {
      kind: 'reply',
      iconKind: isExternal ? 'send' : 'check',
      iconTone: 'ok',
      answerTone: 'tone-reply',
      bridgeTone: 'tone-reply',
      isRunning: false,
      isQuiet: false,
      tagKind: null,
      tagTone: null,
      deliveryTone: deliveryTone ?? 'ok',
    };
  }

  if (decision === 'processing') {
    return {
      kind: 'processing',
      iconKind: 'spinner',
      iconTone: 'running',
      answerTone: 'tone-running',
      bridgeTone: 'tone-running',
      isRunning: true,
      isQuiet: false,
      tagKind: round.started ? 'processing' : 'pending',
      tagTone: 'running',
      deliveryTone: null,
    };
  }

  if (decision === 'queued') {
    return {
      kind: 'queued',
      iconKind: 'clock',
      iconTone: 'queued',
      answerTone: 'tone-queued',
      bridgeTone: 'tone-queued',
      isRunning: false,
      isQuiet: false,
      tagKind: 'queued',
      tagTone: 'queued',
      deliveryTone: null,
    };
  }

  if (decision === 'silent' || decision === 'held') {
    return {
      kind: decision,
      iconKind: 'silent',
      iconTone: 'silent',
      answerTone: 'tone-silent',
      bridgeTone: 'tone-silent',
      isRunning: false,
      isQuiet: true,
      tagKind: decision,
      tagTone: 'silent',
      deliveryTone: null,
    };
  }

  if (decision === 'reaction') {
    const reactions = replies.filter((reply) => reply?.reaction);
    const reactionTone = resolveDeliveryTone(reactions);
    if (reactionTone === 'bad') {
      return {
        kind: 'reaction',
        iconKind: 'error',
        iconTone: 'bad',
        answerTone: 'tone-bad',
        bridgeTone: 'tone-bad',
        isRunning: false,
        isQuiet: false,
        tagKind: null,
        tagTone: null,
        deliveryTone: 'bad',
      };
    }
    if (reactionTone === 'warn') {
      return {
        kind: 'reaction',
        iconKind: 'warn',
        iconTone: 'warn',
        answerTone: 'tone-warn',
        bridgeTone: 'tone-warn',
        isRunning: false,
        isQuiet: false,
        tagKind: null,
        tagTone: null,
        deliveryTone: 'warn',
      };
    }
    if (reactionTone === 'running') {
      return {
        kind: 'reaction',
        iconKind: 'spinner',
        iconTone: 'running',
        answerTone: 'tone-running',
        bridgeTone: 'tone-running',
        isRunning: true,
        isQuiet: false,
        tagKind: null,
        tagTone: null,
        deliveryTone: 'running',
      };
    }
    return {
      kind: 'reaction',
      iconKind: 'smile',
      iconTone: 'reaction',
      answerTone: 'tone-reaction',
      bridgeTone: 'tone-reaction',
      isRunning: false,
      isQuiet: false,
      tagKind: 'reaction',
      tagTone: 'reaction',
      deliveryTone: reactionTone ?? 'ok',
    };
  }

  if (decision === 'covered') {
    return {
      kind: 'covered',
      iconKind: 'merge',
      iconTone: 'covered',
      answerTone: 'tone-covered',
      bridgeTone: 'tone-silent',
      isRunning: false,
      isQuiet: true,
      tagKind: 'covered',
      tagTone: 'covered',
      deliveryTone: null,
    };
  }

  if (decision === 'recorded') {
    return {
      kind: 'recorded',
      iconKind: 'send',
      iconTone: 'info',
      answerTone: 'tone-info',
      bridgeTone: 'tone-info',
      isRunning: false,
      isQuiet: false,
      tagKind: 'recorded',
      tagTone: 'info',
      deliveryTone: null,
    };
  }

  return {
    kind: decision === 'missing' ? 'missing' : 'unrecorded',
    iconKind: 'warn',
    iconTone: 'warn',
    answerTone: 'tone-warn',
    bridgeTone: 'tone-warn',
    isRunning: false,
    isQuiet: false,
    tagKind: 'warn',
    tagTone: 'warn',
    deliveryTone: null,
  };
}
