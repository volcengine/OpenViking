// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { rememberRuntime, runtimeOptions, runtimeText } from '../console/runtime-picker.js';
import { storage } from '../console/storage.js';
import { t } from '../console/i18n.js';

const key = 'superagent-console-recent-runtimes';
const runtimes = [
  { id: 'pi', available: true, builtIn: true },
  { id: 'gone', available: false },
  { id: 'agy', available: true },
  { id: 'codex', available: true },
];
const label = (id) => id === 'agy' ? 'Antigravity' : id;
const options = (ids, query = '') => runtimeOptions(ids, runtimes, label, query);

test('search matches label or id without modifying history or expanding the allowed set', () => {
  storage.setItem(key, 'malformed');
  const allowed = ['pi', 'agy'];
  for (const term of ['  aGy ', 'GRAVITY']) {
    assert.deepEqual(options(allowed, term).map(o => o.id), ['agy']);
  }
  assert.deepEqual(options(allowed, 'codex'), []);
  assert.equal(storage.getItem(key), 'malformed');
  storage.removeItem(key);
});

test('recent choices are unique, bounded, and filtered by capability and availability', () => {
  for (const id of ['old', 'other', 'pi', 'agy', 'codex', 'gone', 'agy']) rememberRuntime(id);
  assert.deepEqual(JSON.parse(storage.getItem(key)), ['agy', 'gone', 'codex', 'pi', 'other']);
  const rows = options(['gone', 'pi', 'agy']);
  assert.deepEqual(rows.map(o => o.id), ['agy', 'pi', 'gone']);
  assert.equal(rows[2].available, false);
  assert.equal(rows[2].rank, -1);
  assert.deepEqual(options(['pi', 'codex']).map(o => o.id), ['codex', 'pi']);
  storage.removeItem(key);
});

test('Pi labels distinguish bundled, standalone and unspecified sources', () => {
  assert.equal(runtimeText({ id: 'pi', builtIn: true }, 'Pi'), 'Pi · ' + t("内置"));
  assert.equal(runtimeText({ id: 'pi', builtIn: false }, 'Pi'), 'Pi · ' + t("独立安装"));
  assert.equal(runtimeText({ id: 'pi' }, 'Pi'), 'Pi');
});
