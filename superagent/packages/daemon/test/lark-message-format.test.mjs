// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { larkMessageFormat } from '../src/lark-message-format.mjs';

it('keeps ordinary chat, native styling and literal punctuation as text', () => {
  for (const body of [
    '收到。[思考]', '第一行\n第二行\n\n第三行', '#8976 已更新', '2*3*4=24', 'a_b_c.txt',
    'https://example.com/a/__b__?x=**y**', '@Alice 看一下', '<b>加粗</b> [思考]',
    '<at user_id="ou_a__b__c"></at> hi', '*未闭合', '**未闭合', '`未闭合',
    String.raw`\**不是加粗\**`, String.raw`\# 标题`, String.raw`\- 项目`,
    '1.2.3', '普通文字 '.repeat(5000), '['.repeat(30_000), 'C*3*D', '2 * 3 * 4',
  ]) assert.equal(larkMessageFormat(body), 'text', body);
});

it('selects post for recognizable Markdown without changing its contents', () => {
  for (const body of [
    '**加粗**', '这是**加粗**文字', '__bold__', '*斜体*', '_italic_', '~~删除~~',
    '`code`', '``a ` b``', '```js\nconst x = "[思考]";\n```', '~~~\ncode\n~~~',
    '# 标题', '  ## 标题', '> 引用', '- 项目', '1. 项目', '1) 项目',
    '标题\n===', '标题\n---', '---', '* * *',
    '[链接](https://example.com/a)', '![图片](https://example.com/a.png)',
    '| A | B |\n| --- | :---: |\n| 1 | 2 |',
    '@Alice **收到** [思考]', '**https://example.com**', '`https://example.com`', 'a*b*c',
  ]) assert.equal(larkMessageFormat(body), 'post', body);
});
