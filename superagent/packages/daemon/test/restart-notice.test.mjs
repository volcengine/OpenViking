// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { restartNoticeEvent, takeRestartNotice, writeRestartNotices } from '../src/restart-notice.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'restart-notice-'));

test('a notice is read once by the instance it names', () => {
  const dir = tmp();
  writeRestartNotices(dir, ['alpha', 'beta'], { action: 'restart', note: 'resume t14', now: 1000 });
  const notice = takeRestartNotice(dir, 'alpha', 2000);
  assert.deepEqual(notice, { action: 'restart', note: 'resume t14', requestedAt: 1000 });
  assert.equal(takeRestartNotice(dir, 'alpha', 2000), null);
  assert.ok(takeRestartNotice(dir, 'beta', 2000));
  const event = restartNoticeEvent(notice, 'alpha', 2000);
  assert.equal(event.kind, 'updater.restarted');
  assert.equal(event.connector, 'updater');
  assert.match(event.content.text, /ovsa restart/);
  assert.match(event.content.text, /resume t14/);
});

test('a notice older than an hour is dropped; a missing one is null', () => {
  const dir = tmp();
  assert.equal(takeRestartNotice(dir, 'alpha'), null);
  writeRestartNotices(dir, ['alpha'], { action: 'upgrade', now: 0 });
  assert.equal(takeRestartNotice(dir, 'alpha', 61 * 60_000), null);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.throws(() => writeRestartNotices(dir, ['alpha'], { action: 'restart', note: 'x'.repeat(2001) }), /--note/);
});
