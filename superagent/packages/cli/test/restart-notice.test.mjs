// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { takeRestartNotice } from '../../daemon/src/restart-notice.mjs';
import { leaveRestartNotices, takeNote } from '../src/updater-client.mjs';

test('--note is taken out of the arguments', () => {
  assert.deepEqual(takeNote(['alpha', '--note', 'resume t14', '--wait']), { note: 'resume t14', rest: ['alpha', '--wait'] });
  assert.deepEqual(takeNote(['alpha']), { note: null, rest: ['alpha'] });
  assert.throws(() => takeNote(['--note']), /--note/);
});

test('notices go to the instances the target restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-notice-cli-'));
  const env = { OV_SUPERAGENT_RESTART_NOTICE_DIR: dir };
  const targets = { alpha: {}, beta: {} };
  leaveRestartNotices({ env, target: 'web', targets, action: 'restart' });
  assert.deepEqual(fs.readdirSync(dir), []);
  leaveRestartNotices({ env, target: 'alpha', targets, action: 'restart', note: 'n' });
  assert.equal(takeRestartNotice(dir, 'alpha').note, 'n');
  assert.equal(takeRestartNotice(dir, 'beta'), null);
  leaveRestartNotices({ env, target: 'all', targets, action: 'upgrade' });
  assert.equal(takeRestartNotice(dir, 'alpha').action, 'upgrade');
  assert.equal(takeRestartNotice(dir, 'beta').action, 'upgrade');
});
