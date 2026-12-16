// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { clipPreviewText, parseInboundContent, splitInlineCode, splitReplySegments } from '../console/activity-card.js';

test('parseInboundContent strips raw connector media keys across channels while keeping plain indentation', () => {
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

  // Slack / OneBot / Email generic [attachment ...] markers
  const slack = parseInboundContent('[attachment type=image id=F08XYZ123 name="screen.png"] 帮忙看看');
  assert.deepEqual(slack, {
    media: [{ kind: 'image', count: 1 }],
    text: '帮忙看看',
  });

  const emailAttachment = parseInboundContent('请看附件\n[attachment 01 name="report.pdf" size=120KB]');
  assert.deepEqual(emailAttachment, {
    media: [{ kind: 'file', count: 1 }],
    text: '请看附件',
  });

  // Weixin and plain English markers
  const weixin = parseInboundContent('[image attachment] [file attachment name="report.pdf"] 对比一下');
  assert.deepEqual(weixin, {
    media: [{ kind: 'image', count: 1 }, { kind: 'file', count: 1 }],
    text: '对比一下',
  });

  const onebotSticker = parseInboundContent('[sticker]');
  assert.deepEqual(onebotSticker, {
    media: [{ kind: 'sticker', count: 1 }],
    text: '',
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

  // Unrelated plain text keeps indentation and alignment intact
  const indented = '  if (ok) {\n    return  1;\n  }';
  assert.deepEqual(parseInboundContent(indented), {
    media: [],
    text: indented,
  });
});

test('splitReplySegments parses inline code and fenced code blocks safely including edge cases', () => {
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

  // Empty fenced block closes cleanly and does not swallow subsequent prose
  const emptyFence = splitReplySegments('示例：\n```js\n```\n后续正常正文');
  assert.deepEqual(emptyFence, [
    { type: 'prose', segments: [{ type: 'text', value: '示例：' }] },
    { type: 'fence', lang: 'js', value: '' },
    { type: 'prose', segments: [{ type: 'text', value: '后续正常正文' }] },
  ]);

  // Mid-line triple backticks do not start a fenced code block
  const midLine = splitReplySegments('请不要用 ```\n这是普通正文第二行');
  assert.equal(midLine.length, 1);
  assert.equal(midLine[0].type, 'prose');

  // Info strings with `#` or extra attributes do not invert code and prose
  const specialInfo = splitReplySegments('前文\n```c#\nvar x = 1;\n```\n后文\n```ts title="a.ts"\nconst y = 2;\n```\n结束');
  assert.deepEqual(specialInfo.map((b) => [b.type, b.lang ?? null, b.value ?? b.segments[0].value]), [
    ['prose', null, '前文'],
    ['fence', 'c#', 'var x = 1;'],
    ['prose', null, '后文'],
    ['fence', 'ts', 'const y = 2;'],
    ['prose', null, '结束'],
  ]);

  // Single-line backtick spans like ```foo``` stay prose rather than opening a fence
  const inlineTriple = splitReplySegments('```foo```\n普通下一行');
  assert.equal(inlineTriple.length, 1);
  assert.equal(inlineTriple[0].type, 'prose');

  // Unterminated fence from preview clipping still closes cleanly as a fence block
  const truncated = '示例：\n```js\nconst x = 1;';
  const blocks = splitReplySegments(truncated);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[1].type, 'fence');
  assert.equal(blocks[1].value, 'const x = 1;');
});

test('clipPreviewText folds long replies and trims orphan opening fences without dropping closing fences', () => {
  const short = clipPreviewText('收到，已处理。', 480, 8);
  assert.deepEqual(short, { clipped: false, text: '收到，已处理。' });

  const orphanFence = ['line1', 'line2', 'line3', '```css', '.a { color: red; }'].join('\n');
  const folded = clipPreviewText(orphanFence, 480, 4);
  assert.equal(folded.clipped, true);
  assert.equal(folded.text, 'line1\nline2\nline3');

  // Character limit cutting immediately after "\n```js\n" still strips the orphan fence header
  const charBoundary = clipPreviewText('12345678\n```js\nconst a = 1;\nconst b = 2;', 15, 8);
  assert.equal(charBoundary.clipped, true);
  assert.equal(charBoundary.text, '12345678');

  // Cutting right after a closing ``` keeps the complete code block intact
  const afterClose = clipPreviewText('前文\n```js\nconst x = 1;\n```\n后续很长很长', 480, 4);
  assert.equal(afterClose.clipped, true);
  assert.equal(afterClose.text, '前文\n```js\nconst x = 1;\n```');
  assert.deepEqual(splitReplySegments(afterClose.text), [
    { type: 'prose', segments: [{ type: 'text', value: '前文' }] },
    { type: 'fence', lang: 'js', value: 'const x = 1;' },
  ]);
});

test('Activity Plan 2 paired split cards preserve dual-theme tokens, cascade order, responsive collapse, and clean default view', async () => {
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

  // `.conv-row.grouped` must precede hover/focused/is-active so focus rings and drawer states are not shadowed
  const idxGrouped = css.indexOf('.conv-row.grouped {');
  const idxFocused = css.indexOf('.conv-row.focused {');
  const idxActive = css.indexOf('.conv-row.is-active {');
  assert.ok(idxGrouped !== -1 && idxFocused !== -1 && idxActive !== -1);
  assert.ok(idxGrouped < idxFocused && idxGrouped < idxActive, '.conv-row.grouped must precede .focused and .is-active');
  assert.match(css, /\.conv-row\.grouped\.focused\s*\{/);

  // Default card view hides internal #seq link while keeping data-seq & aria-current and single duration placement
  const roundViewSection = js.slice(js.indexOf('function roundView('), js.indexOf('function taskChip('));
  assert.match(roundViewSection, /'data-seq':\s*round\.seq != null/);
  assert.match(roundViewSection, /'aria-current':\s*focused \? 'location' : null/);
  assert.match(roundViewSection, /class:\s*'conv-pair-grid'/);
  assert.match(roundViewSection, /class:\s*'conv-card-actions'/);
  assert.doesNotMatch(roundViewSection, /`#\$\{round\.seq\}`/, 'default card view should tuck internal #seq into the inspection drawer');
  const execPartsSection = roundViewSection.slice(roundViewSection.indexOf('const execParts ='), roundViewSection.indexOf('const isBasisActive ='));
  assert.doesNotMatch(execPartsSection, /duration\(round\.durationMs\)/, 'durationMs is already shown in .decision-head and should not duplicate in footer');
});
