// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lazyDetails } from '../console/disclosure.js';
import { inputSections, inputSummary, memoryEvidence, messageMemoryExcerpts, routerInputView } from '../console/router-input.js';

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

test('an initially open trace renders immediately without pinning the automatic selection', () => {
  const h = (tag, props, ...children) => ({ tag, props, children, open: props.open });
  const changes = [];
  const el = lazyDetails(h, { open: true, ontoggle: e => changes.push(e.currentTarget.open) },
    'latest turn', () => 'input');
  assert.deepEqual(el.children, ['latest turn', 'input']);
  el.props.ontoggle({ currentTarget: el });
  assert.deepEqual(changes, []);
  el.open = false;
  el.props.ontoggle({ currentTarget: el });
  assert.deepEqual(changes, [false]);
});

test('a folded Router input mounts each memory once and restores only opened sections on redraw', () => {
  const h = (tag, props, ...children) => ({
    tag, props, open: Boolean(props.open), children: children.flat().filter(Boolean),
    append(...items) { this.children.push(...items); },
    toggle() {
      this.open = !this.open;
      this.props.ontoggle({ currentTarget: this });
    },
  });
  const input = [
    '[chat=room msg=m1 event=e1] question',
    '[daemon preferences msg=m1: preferences]',
    '<memory who="sender" type="preferences">',
    'x'.repeat(12_000) + ' preference tail',
    '</memory>',
    '[daemon recall msg=m1: recall]',
    '<memory type="resource" uri="example">',
    'recall tail',
    '</memory>',
  ].join('\n');
  const keys = new Set();
  const draw = (key) => routerInputView(h, inputSections(input), input, keys, key).children;
  const [message, preferences, recall, raw] = draw('in1');
  assert.equal(message.tag, 'section');
  assert.match(JSON.stringify(message), /question/);
  for (const item of [preferences, recall, raw]) {
    assert.equal(item.tag, 'details');
    assert.deepEqual(item.children.map(child => child.tag), ['summary']);
  }
  preferences.toggle();
  assert.match(JSON.stringify(preferences), /preference tail/);
  preferences.toggle();
  preferences.toggle();
  assert.equal(preferences.children.length, 2);
  assert.equal(draw('in2')[1].open, false);
  const [, again, other] = draw('in1');
  assert.equal(again.open, true);
  assert.match(JSON.stringify(again), /preference tail/);
  assert.equal(other.children.length, 1);
  other.toggle();
  assert.match(JSON.stringify(other), /recall tail/);
  raw.toggle();
  assert.equal(raw.children[1].children[0], input);
});
