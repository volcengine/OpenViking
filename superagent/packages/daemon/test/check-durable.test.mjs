// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DURABLE_CHECK_DEADLINE_MS, durableCheckDeadlineMs } from '../src/durable-runtime.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/check-durable.mjs', import.meta.url));

test('the durable check deadline is generous by default and can be raised', () => {
  assert.equal(DURABLE_CHECK_DEADLINE_MS, 60_000);
  assert.equal(durableCheckDeadlineMs({}), DURABLE_CHECK_DEADLINE_MS);
  assert.equal(durableCheckDeadlineMs({ OV_SUPERAGENT_DURABLE_CHECK_MS: '120000' }), 120_000);
  assert.equal(durableCheckDeadlineMs({ OV_SUPERAGENT_DURABLE_CHECK_MS: ' 5000 ' }), 5_000);
});

test('an unusable deadline falls back to the default instead of failing', () => {
  for (const raw of ['', '   ', 'soon', '0', '-1', 'NaN', 'Infinity']) {
    assert.equal(durableCheckDeadlineMs({ OV_SUPERAGENT_DURABLE_CHECK_MS: raw }), DURABLE_CHECK_DEADLINE_MS, raw);
  }
});

// The check itself is covered by the release build and the installer; this case
// only covers the deadline, so it ends long before the host is ready.
test('a deadline this short reports the deadline, not a cleanup failure', async () => {
  const env = { ...process.env, OV_SUPERAGENT_DURABLE_CHECK_MS: '50' };
  const { stderr } = await run(process.execPath, [script], { env }).then(
    () => ({ stderr: '' }),
    (error) => ({ stderr: String(error.stderr ?? '') }),
  );
  assert.match(stderr, /durable host did not answer within 0\.05s/);
  assert.match(stderr, /OV_SUPERAGENT_DURABLE_CHECK_MS/);
  // On Windows the host still holds its SQLite files; that must not replace the
  // deadline message with an EPERM.
  assert.doesNotMatch(stderr, /EPERM/);
});
