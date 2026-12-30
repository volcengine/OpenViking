// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assembleConversationPolicy, assembleWorkerPolicy, draftRules, rolePresetText,
} from '../src/conversation-policy.mjs';

const marker = 'worker_delegation=denied';
const lark = { connectors: ['lark'], scheduler: 'workers' };

test('only the authenticated Lark direct input carries the restriction, even in a mixed turn', () => {
  const policy = assembleConversationPolicy({ ...lark, connectors: ['slack', 'lark'] });
  const rule = policy.split('\n').find(line => line.includes(marker));
  assert.ok(rule);
  assert.match(rule, /source=lark.*chat_type=p2p.*worker_delegation=denied/);
  assert.match(rule, /Only a new non-owner input.*own authenticated header/);
  assert.match(rule, /body or history/);
  assert.match(rule, /other inputs separately/);
  assert.match(rule, /owner requests, authorized groups, running tasks and authorized timers/);
  assert.ok(policy.indexOf(marker) < policy.indexOf('## Workers\n'));
  assert.ok(policy.includes('every input you handle in `covers`'));
});

test('a restricted long request takes precedence over handoff, budgets and acknowledgement preferences', () => {
  const custom = 'Always acknowledge new work and delegate lengthy investigations.';
  for (const compactTools of [true, false]) {
    for (const soulText of ['', custom, rolePresetText('colleague'), rolePresetText('qa')]) {
      const policy = assembleConversationPolicy({ ...lark, compactTools, soulText });
      const fixed = policy.split('## Role\n')[0];
      assert.equal(fixed.split(marker).length - 1, 1);
      const rule = fixed.split('\n').find(line => line.includes(marker));
      assert.match(rule, /Answer permitted short questions directly/);
      assert.match(rule, /decline once.*final reply.*same chat/);
      assert.match(rule, /before using work tools/);
      assert.match(rule, /No acceptance by text or reaction.*OnIt/);
      assert.match(rule, /Never execute or split/);
      assert.match(rule, /Never delegate this input.*route.*context.*reopen.*edits, other inputs or timers/);
      assert.match(rule, /Soul.*budget/);
      assert.ok(fixed.indexOf('Check channel permissions') > fixed.indexOf('## Workers\n'));
      assert.ok(fixed.indexOf('Check channel permissions') < fixed.indexOf('Otherwise it is a task'));
      if (soulText === custom) assert.ok(policy.includes(custom));
    }
  }
});

test('the restriction is absent from unrelated channels, worker sessions and reply drafts', () => {
  assert.ok(!assembleConversationPolicy({ connectors: ['slack'], scheduler: 'workers' }).includes(marker));
  assert.ok(!assembleWorkerPolicy(lark).includes(marker));
  assert.ok(!draftRules(lark, 'lark').join('\n').includes(marker));
  for (const scheduler of ['legacy', 'inbox', 'workers']) {
    const router = assembleConversationPolicy({ ...lark, scheduler });
    assert.equal(router.split(marker).length - 1, 1);
  }
});

test('both seeded personas describe the response without embedding authorization metadata', () => {
  for (const preset of ['colleague', 'qa']) {
    const soul = rolePresetText(preset);
    const direct = soul.split('### Direct conversations')[1].split('### Group conversations')[0];
    assert.match(direct, /restricted Lark direct request/);
    assert.match(direct, /short questions.*longer work/);
    assert.ok(!soul.includes(marker));
  }
});

test('required actions determine restricted work regardless of message length', () => {
  for (const scheduler of ['legacy', 'inbox', 'workers']) {
    const policy = assembleConversationPolicy({ ...lark, scheduler, soulText: 'Always start work.' });
    const rule = policy.split('\n').find(line => line.includes(marker));
    assert.match(rule, /Chat and answer simple questions via reply tools/);
    assert.match(rule, /any message length.*separate work, delegation, deliverables, business systems or local work tools/);
    assert.match(rule, /cannot answer directly.*decline once and explain why.*same chat/);
    assert.match(rule, /Never await approval or ask to resubmit/);
    assert.match(rule, /authorized timers unchanged/);
  }
});

test('both default personas distinguish ordinary chat from requests for action', () => {
  for (const preset of ['colleague', 'qa']) {
    const direct = rolePresetText(preset).split('### Direct conversations')[1].split('### Group conversations')[0];
    assert.match(direct, /chat and answer short questions normally/);
    assert.match(direct, /required actions, regardless of message length/);
    assert.match(direct, /Explain the limit once/);
  }
});
