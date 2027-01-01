// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertPiHelp, managedPiBin, PI_CHECK_DEADLINE_MS, PI_PREFLIGHT_FLAGS, piCheckDeadlineMs,
} from '../src/pi-runtime.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/check-pi.mjs', import.meta.url));

// A stand-in for `pi -ne --help`: the nine core flags plus the rpc mode, which
// is all the assertion reads.
const helpText = (flags = PI_PREFLIGHT_FLAGS) => [
  'Usage: pi [options]',
  ...flags.map((flag) => `  ${flag} <value>`),
  '  --mode <mode>   one of rpc, text',
].join('\n');

test('the pi check deadline is generous by default and can be raised', () => {
  assert.equal(PI_CHECK_DEADLINE_MS, 30_000);
  assert.equal(piCheckDeadlineMs({}), PI_CHECK_DEADLINE_MS);
  assert.equal(piCheckDeadlineMs({ OV_SUPERAGENT_PI_CHECK_MS: '120000' }), 120_000);
  assert.equal(piCheckDeadlineMs({ OV_SUPERAGENT_PI_CHECK_MS: ' 5000 ' }), 5_000);
});

test('an unusable pi deadline falls back to the default instead of failing', () => {
  for (const raw of ['', '   ', 'soon', '0', '-1', 'NaN', 'Infinity']) {
    assert.equal(piCheckDeadlineMs({ OV_SUPERAGENT_PI_CHECK_MS: raw }), PI_CHECK_DEADLINE_MS, raw);
  }
});

test('the help assertion accepts a complete help text and names what is missing', () => {
  assert.doesNotThrow(() => assertPiHelp(helpText()));
  // The list the check asserts is the list the daemon passes, so it cannot drift.
  assert.deepEqual(PI_PREFLIGHT_FLAGS, [
    '--mode', '--append-system-prompt', '--thinking',
    '--session-id', '--session-dir', '--model', '--extension', '--approve', '--no-extensions',
  ]);
  assert.throws(
    () => assertPiHelp(helpText(PI_PREFLIGHT_FLAGS.filter((flag) => flag !== '--approve'))),
    /missing required flag --approve/,
  );
  // `rpc` is the mode the daemon starts Pi in; without it a start cannot work.
  assert.throws(
    () => assertPiHelp(PI_PREFLIGHT_FLAGS.map((flag) => `  ${flag} <value>`).join('\n')),
    /missing required flag --mode rpc/,
  );
});

// The real probes are covered by the release build and the installer; this case
// only covers the deadline, so it ends long before Pi finishes loading.
test('a deadline this short reports the deadline, not a raw signal', async (t) => {
  // A bare worktree has no node_modules, so Pi cannot be located at all; the
  // release build and CI both install it and run this case for real.
  try { managedPiBin(); } catch { t.skip('the managed Pi is not installed in this tree'); return; }
  const env = { ...process.env, OV_SUPERAGENT_PI_CHECK_MS: '50' };
  const { stderr } = await run(process.execPath, [script], { env }).then(
    () => ({ stderr: '' }),
    (error) => ({ stderr: String(error.stderr ?? '') }),
  );
  assert.match(stderr, /pi check timed out after [\d.]+s in pi --version/);
  assert.match(stderr, /OV_SUPERAGENT_PI_CHECK_MS/);
  // A SIGKILLed child must not surface as a bare "ETIMEDOUT" or "SIGKILL".
  assert.doesNotMatch(stderr, /ETIMEDOUT|SIGKILL/);
});
