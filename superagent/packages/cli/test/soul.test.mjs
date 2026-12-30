// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { rolePresetText } from '../../daemon/src/conversation-policy.mjs';
import { soulWithSubject } from '../../daemon/src/onboarding.mjs';
import { ownSoulUri, seededSoul, soulRole, withNamePlaceholder } from '../src/soul.mjs';

test('the role of a soul is told for the shipped ones, edited or not, and for none of the owner\'s own', () => {
  const [qa, colleague] = ['qa', 'colleague'].map((role) => rolePresetText(role));
  assert.deepEqual([qa, soulWithSubject(qa, 'OpenViking'), colleague, soulWithSubject('# Mine\nBrief.', 'OpenViking'), '# Mine\nBrief.', '', null].map(soulRole),
    ['qa', 'qa', 'colleague', 'qa', null, null, null]);
});

test('a name written into a shipped soul is found, and makes way for the placeholder the daemon fills in', () => {
  for (const role of ['qa', 'colleague']) {
    const shipped = rolePresetText(role);
    const named = shipped.replaceAll('{{AGENT_NAME}}', 'Vika');
    assert.deepEqual([seededSoul(shipped), seededSoul(named)], [{ role, name: null }, { role, name: 'Vika' }]);
    assert.equal(seededSoul(withNamePlaceholder(named)).name, null);
    assert.equal(withNamePlaceholder(shipped), shipped);
  }
  assert.deepEqual(seededSoul('Hand-written soul.'), { role: null, name: null });
  assert.equal(withNamePlaceholder('Hand-written soul.'), 'Hand-written soul.');
  assert.equal(ownSoulUri('bob'), 'viking://~/resources/superagent/bob/SOUL.md');
});
