// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { clipPreviewText, parseInboundContent, splitInlineCode, splitReplySegments } from '../console/activity-card.js';

test('parseInboundContent strips raw connector media keys into clean attachment pills', () => {
  const withImage = parseInboundContent('[image image_key=img_v3_0218e_84a204a2-932e-4e83-95ca-75b9aef140dg] 切换tab，这边有个动画，哪里来的');
  assert.deepEqual(withImage, {
    media: [{ kind: 'image', count: 1 }],
    text: '切换tab，这边有个动画，哪里来的',
  });

  const multi = parseInboundContent('[image image_key=a] [image image_key=b] [file file_key=f1] 帮我对比一下');
  assert.deepEqual(multi, {
    media: [{ kind: 'image', count: 2 }, { kind: 'file', count: 1 }],
    text: '帮我对比一下',
  });

  const plainZh = parseInboundContent('[图片] [语音] 帮我听一下');
  assert.deepEqual(plainZh, {
    media: [{ kind: 'image', count: 1 }, { kind: 'audio', count: 1 }],
    text: '帮我听一下',
  });

  const mediaOnly = parseInboundContent('', 'image');
  assert.deepEqual(mediaOnly, {
    media: [{ kind: 'image', count: 1 }],
    text: '',
  });

  const normalBrackets = parseInboundContent('[WIP] 发布单 1269274045442 可以切流量吗');
  assert.deepEqual(normalBrackets, {
    media: [],
    text: '[WIP] 发布单 1269274045442 可以切流量吗',
  });
});

test('splitReplySegments parses inline code and fenced code blocks safely including truncated fences', () => {
  assert.deepEqual(splitInlineCode('来自 `@openviking/react` 的 `console.css`'), [
    { type: 'text', value: '来自 ' },
    { type: 'code', value: '@openviking/react' },
    { type: 'text', value: ' 的 ' },
    { type: 'code', value: 'console.css' },
  ]);

  const reply = [
    '来自 `@openviking/react`：',
    '```css',
    '.panel:not([hidden]) { animation: slide 260ms; }',
    '```',
    '建议去掉常驻 `animation`。',
  ].join('\n');
  assert.deepEqual(splitReplySegments(reply), [
    {
      type: 'prose',
      segments: [
        { type: 'text', value: '来自 ' },
        { type: 'code', value: '@openviking/react' },
        { type: 'text', value: '：' },
      ],
    },
    {
      type: 'fence',
      lang: 'css',
      value: '.panel:not([hidden]) { animation: slide 260ms; }',
    },
    {
      type: 'prose',
      segments: [
        { type: 'text', value: '建议去掉常驻 ' },
        { type: 'code', value: 'animation' },
        { type: 'text', value: '。' },
      ],
    },
  ]);

  // Unterminated fence from preview clipping still closes cleanly as a fence block
  const truncated = '示例：\n```js\nconst x = 1;';
  const blocks = splitReplySegments(truncated);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type, 'fence');
  assert.equal(blocks[1].value, 'const x = 1;');
});

test('clipPreviewText folds long replies and trims orphan opening fences', () => {
  const short = clipPreviewText('收到，已处理。', 480, 8);
  assert.deepEqual(short, { clipped: false, text: '收到，已处理。' });

  const orphanFence = ['line1', 'line2', 'line3', '```css', '.a { color: red; }'].join('\n');
  const folded = clipPreviewText(orphanFence, 480, 4);
  assert.equal(folded.clipped, true);
  assert.equal(folded.text, 'line1\nline2\nline3');
});

test('Activity Plan 2 paired split cards preserve dual-theme tokens, responsive collapse, and clean default view', async () => {
  const [css, js] = await Promise.all([
    readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
  ]);

  assert.match(css, /--conv-card:\s*light-dark\(/);
  assert.match(css, /--conv-card-hover:\s*light-dark\(/);
  assert.match(css, /\.conv-pair-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*35%\)\s+36px\s+minmax\(0,\s*1fr\)/);
  assert.match(css, /\.conv-bridge\s*\{/);
  assert.match(css, /\.conv-answer-box\s*\{/);
  assert.match(css, /\.conv-media-pill\s*\{/);
  assert.match(css, /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?\.conv-pair-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?\.conv-bridge-icon\s*\{[^}]*transform:\s*rotate\(90deg\)/);

  // Default card view hides internal #seq link while keeping data-seq & aria-current
  const roundViewSection = js.slice(js.indexOf('function roundView('), js.indexOf('function taskChip('));
  assert.match(roundViewSection, /'data-seq':\s*round\.seq != null/);
  assert.match(roundViewSection, /'aria-current':\s*focused \? 'location' : null/);
  assert.match(roundViewSection, /class:\s*'conv-pair-grid'/);
  assert.match(roundViewSection, /class:\s*'conv-card-actions'/);
  assert.doesNotMatch(roundViewSection, /`#\$\{round\.seq\}`/, 'default card view should tuck internal #seq into the inspection drawer');
});
