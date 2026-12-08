// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../console/theme.js', import.meta.url), 'utf8');
function fixture(saved, blocked = false) {
  const callbacks = {};
  const picker = { value: '', addEventListener: (event, fn) => { callbacks[`picker:${event}`] = fn; } };
  const root = { dataset: {} };
  const media = { matches: false, addEventListener: (event, fn) => { callbacks[`media:${event}`] = fn; } };
  const storage = { getItem: () => { if (blocked) throw Error('blocked'); return saved; }, setItem: (_, value) => { if (blocked) throw Error('blocked'); saved = value; } };
  vm.runInNewContext(source, { window: { matchMedia: () => media, addEventListener: (event, fn) => { callbacks[event] = fn; } },
    document: { documentElement: root, getElementById: () => picker, addEventListener: (event, fn) => { callbacks[event] = fn; } }, localStorage: storage });
  callbacks.DOMContentLoaded();
  return { callbacks, picker, root, media, saved: () => saved };
}
test('theme follows system changes until explicitly selected, persists, and syncs across tabs', () => {
  const f = fixture(null);
  assert.equal(f.root.dataset.theme, 'light');
  f.media.matches = true; f.callbacks['media:change']();
  assert.equal(f.root.dataset.theme, 'dark');
  f.callbacks['picker:change']({ target: { value: 'dark' } });
  assert.equal(f.saved(), 'dark');
  f.media.matches = false; f.callbacks['media:change']();
  assert.equal(f.root.dataset.theme, 'dark');
  f.callbacks.storage({ key: 'ovsa-console-theme', newValue: 'light' });
  assert.equal(f.root.dataset.theme, 'light');
  assert.equal(f.picker.value, 'light');
});
test('theme tolerates unavailable storage and invalid saved values', () => {
  assert.equal(fixture('invalid').root.dataset.theme, 'light');
  assert.equal(fixture('ocean').picker.value, 'system');
  const f = fixture(null, true);
  f.callbacks['picker:change']({ target: { value: 'dark' } });
  assert.equal(f.root.dataset.theme, 'dark');
});
