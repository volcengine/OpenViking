// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { groupPresentation, sendCard } from '../src/dingtalk/folded-reply.mjs';

const presentation = body => groupPresentation({ type: 'markdown', text: '<!-- dingtalk:card -->\n' + body }, true);

test('two independent panels keep the conclusion visible', () => {
  const { card } = presentation('Visible lead\n## First\nFirst detail\n## Second\nSecond detail');
  const [surface, update] = JSON.parse(card.input).map(item => JSON.parse(item));
  const nodes = new Map(update.updateComponents.components.map(node => [node.id, node]));
  assert.deepEqual(nodes.get('root').children, ['lead', 'fold-0', 'fold-1']);
  for (let i = 0; i < 2; i++) {
    assert.equal(nodes.get('fold-' + i).component, 'CollapsiblePanel');
    assert.deepEqual(nodes.get('fold-' + i).children, ['body-' + i]);
    assert.equal(nodes.get('body-' + i).content.path, '/reply/section_' + i);
  }
  assert.deepEqual(surface.createSurface.dataModel.reply,
    { markdown: 'Visible lead', section_0: 'First detail', section_1: 'Second detail' });
});

test('a rich quote card keeps one visible Markdown block and no automatic folds', () => {
  const text = '**Result**: complete';
  const { card } = presentation(text);
  const [surface, update] = JSON.parse(card.input).map(item => JSON.parse(item));
  assert.equal(surface.createSurface.dataModel.reply.markdown, text);
  assert.deepEqual(update.updateComponents.components.map(node => node.component), ['Column', 'Markdown']);
});

test('unmarked Markdown stays untouched and fences preserve literal headings', () => {
  const text = '**Answer**\n## Evidence\nDetail';
  assert.deepEqual(groupPresentation({ type: 'markdown', text }, true), { text });
  const { card } = presentation('Lead\r\n~~~js\r\n## code\r\n~~~\r\n## Evidence\r\nDetail');
  assert.deepEqual(card.bodyIds, ['lead', 'body-0']);
  assert.equal(JSON.parse(JSON.parse(card.input)[0]).createSurface.dataModel.reply.markdown, 'Lead\n~~~js\n## code\n~~~');
});

test('unsupported or invalid cards retain all Markdown without the control line', () => {
  for (const text of ['![](image.png)', '## No lead\nBody', 'Lead\n## Blank\n', 'Lead\n~~~',
    'Lead' + '\n## Section\nDetail'.repeat(7), '文'.repeat(4000), 'Lead\n## <tag>\nBody']) {
    assert.deepEqual(presentation(text), { text });
  }
  assert.throws(() => presentation(' '), /requires a message body/);
});

test('card CLI arguments use a fixed summary and keep reply text in stdin', async () => {
  const lead = 'Visible example lead';
  const { card } = presentation(lead + '\n## Evidence\nExample detail');
  const group = 'group-fixture';
  const calls = [];
  const messageId = await sendCard(async (args, input) => {
    calls.push({ args, input });
    if (args.includes('--dry-run')) {
      return {
        tool: 'create_and_send_a2ui_card', dry_run: true, executed: false,
        arguments: { flowStatus: 'PROCESSING', supportForward: false, openConversationId: group },
      };
    }
    if (args.includes('send-a2ui-card')) {
      return { success: true, result: { bizId: 'card-fixture', openMessageId: 'message-fixture' } };
    }
    return { success: true, result: { bizId: 'card-fixture', flowStatus: 'FINISH' } };
  }, { group, card, deadline: Date.now() + 5000 });

  assert.equal(messageId, 'message-fixture');
  assert.equal(calls.length, 3);
  for (const { args, input } of calls.slice(0, 2)) {
    assert.equal(args[args.indexOf('--summary') + 1], 'Markdown');
    assert.equal(args[args.indexOf('--content') + 1], '-');
    assert.ok(args.every(arg => !arg.includes(lead)));
    const [surface] = JSON.parse(input).map(item => JSON.parse(item));
    assert.equal(surface.createSurface.dataModel.reply.markdown, lead);
  }
});
