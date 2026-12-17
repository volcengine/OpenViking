// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';

const CATALOG = 'https://dingtalk.com/card/a2ui/catalogs/public/catalog.json';
const MAX_CARD_BYTES = 12 * 1024;
const MAX_FOLD_SECTIONS = 6;
const UNSUPPORTED_MARKDOWN = /!\[|<\s*(?:img\b|@|a\b[^>]*\batId\b)/iu;
const ID = /^[A-Za-z0-9+$@_=./:-]{1,256}$/u;

// Only the first line opts in. A heading inside a code fence is not a panel.
const CARD = /^<!-- dingtalk:card -->\r?\n/u;

export function groupPresentation(content, eligible) {
  const { text } = content;
  if (content.type !== 'markdown' || typeof text !== 'string' || !CARD.test(text)) return { text };
  const markdown = text.replace(CARD, '');
  if (!markdown.trim()) throw new Error('DingTalk card requires a message body');
  const fallback = { text: markdown };
  if (!eligible || content.mentions?.length || UNSUPPORTED_MARKDOWN.test(markdown) ||
      Buffer.byteLength(markdown) > MAX_CARD_BYTES) return fallback;

  const lead = [];
  const sections = [];
  let lines = lead;
  let fence;
  for (const line of markdown.split(/\r?\n/u)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
    } else if (marker) {
      fence = marker[1];
    } else if (line.startsWith('## ')) {
      const title = line.slice(3).trim();
      if (!title || [...title].length > 46 || /[\x00-\x1f<>]/u.test(title) ||
          sections.length >= MAX_FOLD_SECTIONS) return fallback;
      lines = [];
      sections.push({ title, lines });
      continue;
    }
    lines.push(line);
  }
  const reply = { markdown: lead.join('\n').trimEnd() };
  if (!reply.markdown || fence) return fallback;
  const root = { id: 'root', component: 'Column', children: ['lead'] };
  const components = [root, { id: 'lead', component: 'Markdown', content: { path: '/reply/markdown' } }];
  const bodyIds = ['lead'];
  for (const [i, section] of sections.entries()) {
    const panel = 'fold-' + i;
    const body = 'body-' + i;
    const binding = 'section_' + i;
    const { title } = section;
    reply[binding] = section.lines.join('\n').trimEnd();
    if (!reply[binding]) return fallback;
    root.children.push(panel);
    bodyIds.push(body);
    components.push(
      { id: panel, component: 'CollapsiblePanel', title, children: [body], fallbackMarkdown: title },
      { id: body, component: 'Markdown', content: { path: '/reply/' + binding } },
    );
  }
  const surfaceId = 'reply-' + createHash('sha256').update(markdown).digest('hex').slice(0, 16);
  const messages = [
    { version: 'v1.0', createSurface: { surfaceId, catalogId: CATALOG, dataModel: { reply } } },
    { version: 'v1.0', updateComponents: { surfaceId, components } },
  ];
  const input = JSON.stringify(messages.map(message => JSON.stringify(message)));
  if (Buffer.byteLength(input) > MAX_CARD_BYTES) return fallback;
  const summary = Array.from(reply.markdown.split('\n', 1)[0]).slice(0, 46).join('').trim();
  return { text: markdown, card: { surfaceId, input, bodyIds, summary } };
}

function validId(value) {
  return typeof value === 'string' && ID.test(value) && !value.startsWith('-');
}

function matchesPreview(result, group, quote) {
  const args = result?.arguments;
  return result?.tool === 'create_and_send_a2ui_card' && result.dry_run === true &&
    result.executed === false && !result.error && result.success !== false &&
    args?.flowStatus === 'PROCESSING' && args.supportForward === false &&
    args.openConversationId === group && args.receiverOpenDingTalkId == null &&
    (quote === undefined ? !Object.hasOwn(args, 'replyTo') : args.replyTo?.referenceOpenMessageId === quote);
}

function receipt(result) {
  const data = result?.result ?? result?.data ?? result;
  if (!data || result.error || result.success === false || result.dry_run === true ||
      result.executed === false || data.success === false || data.error ||
      data.dry_run === true || data.executed === false) {
    throw new Error('DingTalk card delivery unconfirmed; do not resend');
  }
  return data;
}

// A null result is safe to fall back from. Once the create is attempted, any
// failure must propagate as uncertain to the existing non-idempotent outbox.
export async function sendCard(invoke, { group, quote, card, deadline }) {
  if (!validId(group) || (quote !== undefined && !validId(quote))) return null;
  const args = ['chat', 'message', 'send-a2ui-card', '--conversation-id', group,
    '--content', '-', '--summary', card.summary && !card.summary.startsWith('-') ? card.summary : 'Markdown', '--support-forward=false'];
  if (quote !== undefined) args.push('--reference-open-message-id', quote);
  const remaining = () => deadline - Date.now();
  // Reserve at least half of the original budget for the ordinary send.
  const previewMs = Math.floor(remaining() / 2);
  if (previewMs < 1) return null;
  try {
    const preview = await invoke([...args, '--dry-run'], card.input, previewMs);
    if (!matchesPreview(preview, group, quote)) return null;
  } catch {
    return null;
  }
  const createMs = remaining();
  if (createMs <= 0) return null;
  const created = receipt(await invoke([...args, '--yes'], card.input, createMs));
  const bizId = created.bizId ?? created.bizCardId;
  if (!validId(bizId) || (created.openConversationId != null && created.openConversationId !== group) ||
      created.receiverOpenDingTalkId != null ||
      (created.replyTo != null && created.replyTo.referenceOpenMessageId !== quote)) {
    throw new Error('DingTalk card creation unconfirmed; do not resend');
  }
  const { surfaceId, bodyIds } = card;
  const annotations = bodyIds.map(componentId => ({ surfaceId, componentId, type: 'artifact' }));
  const finish = ['chat', 'message', 'update-a2ui-card', '--biz-id', bizId, '--content', '-',
    '--flow-status', 'FINISH', '--a2ui-annotations', JSON.stringify(annotations), '--yes'];
  const update = { version: 'v1.0', updateDataModel: { surfaceId, path: '/reply/state', value: 'finished' } };
  const finishMs = remaining();
  if (finishMs <= 0) throw new Error('DingTalk card completion timed out; do not resend');
  const finished = receipt(await invoke(finish, JSON.stringify([JSON.stringify(update)]), finishMs));
  const id = finished.bizId ?? finished.bizCardId;
  if ((id != null && id !== bizId) || (id == null && finished !== true && finished.success !== true) ||
      (finished.flowStatus != null && !['FINISH', 3, '3'].includes(finished.flowStatus))) {
    throw new Error('DingTalk card completion unconfirmed; do not resend');
  }
  return validId(created.openMessageId) ? created.openMessageId : { card_biz_id: bizId };
}
