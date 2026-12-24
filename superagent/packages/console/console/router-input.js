// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { lazyDetails, rememberOpen } from './disclosure.js';

export { inputSections, messageMemoryExcerpts } from './router-input-sections.js';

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

export function isMemorySection(section) {
  return section.kind === 'preferences' || section.kind === 'recall';
}

export function visibleBody(section) {
  if (!isMemorySection(section)) return section.body;
  return section.body.replace(/^<memory [^>]*>\s*$/gm, '').replace(/^<\/memory>\s*$/gm, '').trim();
}

export function routerInputView(h, sections, original, openKeys, stepKey) {
  const labels = {
    input: t("输入正文"), message: t("收到的消息"), context: t("补充上下文"),
    preferences: t("附带偏好"), recall: t("自动召回"),
    handback: t("Worker 退回消息"), report: t("Worker 报告"),
  };
  const persist = key => rememberOpen(openKeys, stepKey + ':' + key);
  const scrollKey = key => stepKey && stepKey + ':' + key;
  const raw = (label, key, text) => lazyDetails(h, { class: 'prompt-raw', ...persist(key) },
    h('summary', {}, label), () => h('pre', { 'data-scroll-key': scrollKey(key) }, text));
  return h('div', { class: 'prompt-sections' },
    sections.map((section, index) => {
      const title = labels[section.kind];
      const attrs = { class: 'prompt-section', 'data-kind': section.kind };
      const marker = () => section.metadata && raw(t("原始标记"), 'marker-' + index, section.metadata);
      if (isMemorySection(section)) {
        return lazyDetails(h, { ...attrs, ...persist('memory-' + index) },
          h('summary', {}, title), () => h('div', { class: 'prompt-memory-body', 'data-scroll-key': scrollKey('memory-' + index) },
            readableText(h, visibleBody(section)), marker()));
      }
      return h('section', attrs, h('header', {}, h('h4', {}, title)),
        section.body && readableText(h, section.body), marker());
    }),
    raw(t("原始输入"), 'raw', original));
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
