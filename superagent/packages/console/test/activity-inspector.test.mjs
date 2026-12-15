// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalReviewKey,
  clearReviewForSeq,
  readReviewForSeq,
  writeReviewForSeq,
} from '../console/activity-inspector.js';

function withMockLocalStorage(fn) {
  const store = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    get length() { return store.size; },
    key(index) { return [...store.keys()][index] ?? null; },
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(String(key), String(value)); },
    removeItem(key) { store.delete(String(key)); },
    clear() { store.clear(); },
  };
  try {
    return fn(store);
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
}

test('activity review storage preserves canonical vika-review keys across routing and decision cases', () => {
  withMockLocalStorage((store) => {
    const routingKey = canonicalReviewKey({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1097,
      round: { seq: 1097, eventId: 'ev_1097', tasks: [{ id: 't42' }] },
    });
    assert.equal(routingKey, 'vika-review:local:alpha:1097:routing:t42:1:ev_1097');

    const decisionKey = canonicalReviewKey({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1094,
      round: { seq: 1094, eventId: 'ev_1094', tasks: [] },
    });
    assert.equal(decisionKey, 'vika-review:local:alpha:1094:decision:-:-:ev_1094');

    const { persisted } = writeReviewForSeq({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1094,
      round: { seq: 1094, eventId: 'ev_1094', tasks: [] },
      values: { decision: 'unreasonable', expectedAction: 'reply', delegation: '', note: 'Should answer directly' },
    });
    assert.equal(persisted, true);
    assert.equal(store.has(decisionKey), true);

    const loaded = readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1094 });
    assert.equal(loaded.decision, 'unreasonable');
    assert.equal(loaded.expectedAction, 'reply');
    assert.equal(loaded.note, 'Should answer directly');
    assert.ok(loaded.savedAt);

    clearReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1094 });
    assert.equal(store.has(decisionKey), false);
    assert.equal(readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1094 }), null);
  });
});

test('activity review storage reuses existing router-review keys and upgrades to canonical reviewCase keys without duplicates', () => {
  withMockLocalStorage((store) => {
    const legacyKey = 'vika-review:local:alpha:1097:routing:t42:2:ev_1097';
    store.set(legacyKey, JSON.stringify({ decision: 'reasonable', delegation: 'reasonable', note: 'From router-review' }));

    const found = readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1097 });
    assert.equal(found.key, legacyKey);
    assert.equal(found.decision, 'reasonable');
    assert.equal(found.note, 'From router-review');

    writeReviewForSeq({
      sourceId: 'local',
      instanceId: 'alpha',
      seq: 1097,
      reviewCase: { caseId: 'alpha:1097:routing:t42:2', anchor: { eventId: 'ev_1097' } },
      values: { decision: 'insufficient', expectedAction: '', delegation: 'insufficient', note: 'Need earlier context' },
    });
    assert.equal(store.size, 1);
    assert.equal(readReviewForSeq({ sourceId: 'local', instanceId: 'alpha', seq: 1097 }).decision, 'insufficient');
  });
});
