// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseTraexQuotaRouting } from '../src/traex-quota-config.mjs';
import { parseQuotaSnapshot, readQuotaSnapshot, TraexQuotaRouter } from '../src/traex-quota.mjs';

const models = [
  { model: 'gpt-primary', quotaKey: 'primary' },
  { model: 'gpt-backup', quotaKey: 'backup' },
  { model: 'gpt-spare', quotaKey: 'spare' },
];
const config = parseTraexQuotaRouting({ enabled: true, models, pollMs: 5_000 });
const preferred = { model: 'gpt-primary', effort: 'high' };
const backup = { model: 'GPT-Backup', effort: 'medium' };
const spare = { model: 'gpt-spare', effort: 'high' };
const catalogue = [
  { id: backup.model, efforts: ['medium'] },
  { id: spare.model, efforts: ['high'] },
];
const raw = (observedAt, usedPercent, resetsAt, backupUsed = 10) => ({
  version: 1,
  observedAt,
  daily: {
    primary: { usedPercent, resetsAt },
    backup: { usedPercent: backupUsed, resetsAt },
    spare: { usedPercent: 30, resetsAt },
  },
});

test('quota routing is opt-in and rejects ambiguous or unsupported configuration', () => {
  assert.equal(parseTraexQuotaRouting().enabled, false);
  assert.equal(config.switchAbovePercent, 80);
  assert.throws(() => parseTraexQuotaRouting({ enabled: true }), /models/);
  assert.throws(() => parseTraexQuotaRouting({ models: [models[0], { ...models[1], quotaKey: 'primary' }] }), /duplicates/);
  assert.throws(() => parseTraexQuotaRouting({ switchAbovePercent: 100 }), /switchAbovePercent/);
  assert.throws(() => parseTraexQuotaRouting({ pollMs: 999 }), /pollMs/);
});

test('uses a strict threshold and keeps the backup until a new quota window is observed', () => {
  let now = 5_000;
  const router = new TraexQuotaRouter(config, () => now);
  function step(time, snapshot, available = catalogue) {
    now = time;
    router.update(parseQuotaSnapshot(snapshot, now));
    return router.choose(preferred, available);
  }
  assert.equal(step(5_000, raw(5_000, 80, 30_000)), preferred);
  assert.deepEqual(step(8_000, raw(8_000, 80.01, 30_000), [catalogue[1]]), spare);
  assert.deepEqual(step(10_000, raw(10_000, 85, 30_000, 80.01)), spare);
  assert.deepEqual(step(12_000, raw(12_000, 85, 30_000)), backup);
  const manual = { model: 'gpt-manual', effort: '' };
  assert.equal(router.choose(manual, catalogue), manual);
  assert.deepEqual(step(20_000, raw(20_000, 7, 30_000)), backup);
  assert.deepEqual(step(30_000, null), backup);
  assert.deepEqual(step(31_000, raw(29_000, 3, 60_000)), backup);
  assert.equal(step(32_000, raw(32_000, 3, 60_000)), preferred);
});

test('tries another eligible backup without a primary reading after routing away', () => {
  let now = 5_000;
  const router = new TraexQuotaRouter(config, () => now);
  function step(time, snapshot, available = catalogue) {
    now = time;
    router.update(parseQuotaSnapshot(snapshot, now));
    return router.choose(preferred, available);
  }
  function withoutPrimary(time, backupUsed) {
    const snapshot = raw(time, 85, 30_000, backupUsed);
    delete snapshot.daily.primary;
    return snapshot;
  }
  assert.equal(step(5_000, withoutPrimary(5_000, 10)), preferred);
  assert.deepEqual(step(6_000, raw(6_000, 85, 30_000)), backup);
  assert.deepEqual(step(7_000, withoutPrimary(7_000, 95)), spare);
  assert.deepEqual(step(8_000, raw(8_000, 85, 30_000)), backup);
  assert.deepEqual(step(9_000, withoutPrimary(9_000, 10), [catalogue[1]]), spare);
  assert.equal(step(31_000, raw(31_000, 7, 60_000)), preferred);
});

test('stale or missing observations cannot start an automatic switch', () => {
  const router = new TraexQuotaRouter(config, () => 20_000);
  router.update(parseQuotaSnapshot(raw(9_000, 85, 60_000), 20_000));
  assert.equal(router.choose(preferred, catalogue), preferred);
  router.update(parseQuotaSnapshot(raw(20_000, 85, 60_000), 20_000));
  router.update(parseQuotaSnapshot(raw(19_000, 85, 60_000), 20_000));
  assert.equal(router.choose(preferred, catalogue), preferred);
  router.update(parseQuotaSnapshot(raw(20_000, 85, 60_000), 20_000));
  assert.equal(router.choose(preferred, []), preferred);
});

test('validates timestamps and reads only bounded regular-file snapshots', async (t) => {
  assert.equal(parseQuotaSnapshot(raw(6_000, 85, 30_000), 5_000), null);
  const partial = parseQuotaSnapshot(raw(5_000, 101, 30_000), 5_000);
  assert.deepEqual([...partial.entries.keys()], ['backup', 'spare']);
  const dir = await mkdtemp(path.join(tmpdir(), 'ovsa-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'traex-quota.json');
  await writeFile(file, JSON.stringify(raw(5_000, 85, 30_000)));
  assert.deepEqual((await readQuotaSnapshot(file, () => 5_000)).entries.get('primary'), { usedPercent: 85, resetsAt: 30_000 });
  assert.equal(await readQuotaSnapshot(dir, () => 5_000), null);
  await writeFile(file, ' '.repeat(16 * 1024 + 1));
  assert.equal(await readQuotaSnapshot(file, () => 5_000), null);
});
