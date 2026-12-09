// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageMemoryExcerpts } from '../console/router-input.js';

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
