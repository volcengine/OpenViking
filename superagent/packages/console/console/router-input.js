// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';

export function inputSections(value) {
  const lines = String(value ?? '').split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const message = /^(\[chat=[^\]]+\])\s*(.*)$/.exec(line);
    const daemon = /^(\[daemon (context|preferences|recall) (?:message_id|msg|event)=[^\]]+\])\s*$/.exec(line);
    const handback = /^\[task handback\] task=\S+ title=".*?" reason="(.*)"\s*$/.exec(line);
    const report = /^\[task report\] task=\S+ (?:round=\d+ )?state=\S+ /.test(line);
    if (message || daemon || handback || report) {
      const kind = message ? 'message' : daemon ? daemon[2] : handback ? 'handback' : 'report';
      current = { kind, metadata: (message ?? daemon)?.[1] ?? line, lines: [] };
      sections.push(current);
      if (message?.[2]) current.lines.push(message[2]);
      if (handback) current.lines.push(handback[1]);
    } else if (current?.kind !== 'handback' || !line.startsWith('These inputs reached that task, but it will not handle them')) {
      if (!current) {
        current = { kind: 'input', metadata: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
    }
  }
  return sections.map(({ kind, metadata, lines: body }) => ({ kind, metadata, body: body.join('\n').trim() }));
}

// Match the daemon marker to the message, since a turn can carry several inputs.
export function messageMemoryExcerpts(input, { messageId, eventId }) {
  const opening = /^<memory (?:who="([^"\r\n]*)" )?type="([^"\r\n]*)"(?: uri="([^"\r\n]*)")?(>| \/>)[ \t]*(?:\r?\n|$)/gm;
  const closing = /^<\/memory>[ \t]*\r?$/m;
  return inputSections(input).flatMap(({ kind, metadata, body }) => {
    if (kind !== 'preferences' && kind !== 'recall') return [];
    const marker = /^\[daemon (?:preferences|recall) (message_id|msg|event)=([^\s]+): /.exec(metadata);
    if (!marker || marker[2] !== (marker[1] === 'event' ? eventId : messageId)) return [];
    const blocks = [...body.matchAll(opening)];
    return blocks.flatMap((block, index) => {
      const [, who, type, uri, delimiter] = block;
      if (kind === 'preferences' ? type !== 'preferences' || !['owner', 'sender'].includes(who) || uri : !uri) return [];
      const content = body.slice(block.index + block[0].length, blocks[index + 1]?.index);
      const end = closing.exec(content);
      return [{
        kind, who, uri,
        text: delimiter === '>' ? content.slice(0, end?.index).trim() : '',
        clipped: delimiter === '>' && !end,
      }];
    });
  });
}

// Render only the plaintext structure of a retained prompt. References and
// literal markup stay text, including any HTML that arrived in a message.
export function readableText(h, value) {
  const inline = (text) => text.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/).map((part, index) => {
    if (index % 2 === 0) return part;
    return part.charCodeAt(0) === 96 ? h('code', {}, part.slice(1, -1)) : h('strong', {}, part.slice(2, -2));
  });
  const groups = [];
  let lines = [];
  const flush = () => {
    if (lines.length) groups.push(h('p', {}, inline(lines.join('\n'))));
    lines = [];
  };
  let bullets = [];
  const flushBullets = () => {
    if (bullets.length) groups.push(h('ul', {}, bullets.map((item) => h('li', {}, inline(item)))));
    bullets = [];
  };
  for (const line of String(value ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      flush();
      bullets.push(bullet[1]);
    } else {
      flushBullets();
      if (heading) {
        flush();
        groups.push(h('h5', {}, inline(heading[1])));
      } else if (!line.trim()) flush();
      else lines.push(line);
    }
  }
  flush();
  flushBullets();
  return h('div', { class: 'prompt-prose' }, groups);
}

function visibleBody(section) {
  if (section.kind !== 'preferences' && section.kind !== 'recall') return section.body;
  return section.body.replace(/^<memory [^>]*>\s*$/gm, '').replace(/^<\/memory>\s*$/gm, '').trim();
}

export function routerInputView(h, sections, original) {
  const labels = {
    input: t("输入正文"), message: t("收到的消息"), context: t("补充上下文"),
    preferences: t("附带偏好"), recall: t("自动召回"),
    handback: t("Worker 退回消息"), report: t("Worker 报告"),
  };
  return h('div', { class: 'prompt-sections' },
    sections.map((section) => {
      const text = visibleBody(section);
      return h('section', { class: 'prompt-section', 'data-kind': section.kind },
        h('header', {}, h('h4', {}, labels[section.kind])),
        text && readableText(h, text),
        section.metadata && h('details', { class: 'prompt-raw' },
          h('summary', {}, t("原始标记")), h('pre', {}, section.metadata)));
    }),
    h('details', { class: 'prompt-raw' },
      h('summary', {}, t("原始输入")), h('pre', {}, original)));
}

export function inputSummary(sections) {
  return (sections.find(({ kind, body }) => kind === 'handback' && body)
    ?? sections.find(({ kind, body }) => kind === 'message' && body)
    ?? sections.find(({ kind, body }) => (kind === 'input' || kind === 'context') && body)
    ?? sections.find(({ body }) => body))?.body ?? '';
}

// Keep the evidence next to its message, even for a mixed Router turn.
export function memoryEvidence(h, blocks) {
  if (!blocks.length) return null;
  return h('details', { class:'review-disclosure th-memory' },
    h('summary', {}, t("偏好与自动召回"), ' · ', blocks.length),
    blocks.map(item => h('section', { class:'memory-input-excerpt' },
      h('h4', {}, item.kind === 'recall' ? t("自动召回") : item.who === 'sender'
        ? t("消息发送者的偏好") : t("实例所有者的偏好")),
      item.clipped && h('p', { class:'muted' }, t("仅显示留存的部分正文。")),
      item.text ? h('pre', { class:'memory-preview' }, item.text)
        : h('p', { class:'muted' }, t("这条轨迹没有保留记忆正文。")))));
}
