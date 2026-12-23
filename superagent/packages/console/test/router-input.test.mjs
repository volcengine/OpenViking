// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inputSections, inputSummary, memoryEvidence, messageMemoryExcerpts } from '../console/router-input.js';

test('a handback reason, the returned message, and a batched Worker report are separate model inputs', () => {
  const handback = '[task handback] task=t7 title="Check the run" reason="The sender addressed another person."';
  const report = '[task report] task=t7 round=2 state=dropped title="Check the run" requester=Alice';
  const sections = inputSections([
    handback,
    'These inputs reached that task, but it will not handle them and nothing has answered them: decide on each as a new input (a new task, an answer, or nothing). Never route them back to that task.',
    '[chat=example source=lark msg=om_3 event=e3] I will ask the author directly.',
    report,
    'summary:',
    '| The Worker returned this message.',
  ].join('\n'));

  assert.deepEqual(sections, [
    { kind: 'handback', metadata: handback, body: 'The sender addressed another person.' },
    { kind: 'message', metadata: '[chat=example source=lark msg=om_3 event=e3]', body: 'I will ask the author directly.' },
    { kind: 'report', metadata: report, body: 'summary:\n| The Worker returned this message.' },
  ]);
  assert.equal(inputSummary(sections), 'The sender addressed another person.');
});

test('message memory excerpts keep batched messages separate and mark the retained cutoff', () => {
  const input = [
    '[daemon preferences msg=om_1: standing preferences for this line]',
    '<memory who="owner" type="preferences">',
    'another message',
    '</memory>',
    '[daemon preferences message_id=om_10: standing preferences for this line]',
    '<memory who="owner" type="preferences">',
    'this message',
    '</memory>',
    '<memory who="sender" type="preferences">',
    'partial text…',
  ].join('\n');

  const excerpts = messageMemoryExcerpts(input, { messageId: 'om_10' });
  assert.deepEqual(excerpts.map(({ who, text, clipped }) => ({ who, text, clipped })), [
    { who: 'owner', text: 'this message', clipped: false },
    { who: 'sender', text: 'partial text…', clipped: true },
  ]);
  assert.deepEqual(messageMemoryExcerpts(input, { messageId: 'om_100' }), []);
});

test('task history discloses long memory as plain text and identifies partial and reference-only blocks', () => {
  const h = (tag, props, ...children) => ({ tag, props, children: children.flat().filter(Boolean) });
  assert.equal(memoryEvidence(h, []), null);
  const text = 'a'.repeat(6400) + '<strong>sender</strong>';
  const view = memoryEvidence(h, [
    { kind: 'preferences', who: 'owner', text: 'owner' },
    { kind: 'preferences', who: 'sender', text, clipped: true },
    { kind: 'recall', text: '' },
  ]);
  assert.equal(view.tag, 'details');
  const [summary, owner, sender, recall] = view.children;
  assert.equal(summary.tag, 'summary');
  assert.notDeepEqual(owner.children[0], sender.children[0]);
  assert.equal(sender.children[1].tag, 'p');
  assert.deepEqual(sender.children[2], h('pre', { class: 'memory-preview' }, text));
  assert.equal(recall.children[1].tag, 'p');
});
