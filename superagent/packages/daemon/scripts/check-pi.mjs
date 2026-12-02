// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawnSync } from 'node:child_process';
import { assertPiHelp, assertPiVersion, managedPiBin, piCheckDeadlineMs, piCommand, PI_VERSION } from '../src/pi-runtime.mjs';

// Run the same two probes the daemon runs at startup, in the same order, so this
// check fails where the daemon would. `--version` proves the pinned build runs;
// `--help` is the one that loads every extension Pi discovers, OpenViking's
// ov-isolation.mjs included, so a broken extension fails here instead of on the
// first message.
const deadlineMs = piCheckDeadlineMs();
const startedAt = Date.now();
const remaining = () => Math.max(1, deadlineMs - (Date.now() - startedAt));

function probe(args) {
  const { command, args: argv } = piCommand(managedPiBin(), args);
  // SIGKILL, because a cold Pi still reading its modules ignores the default
  // SIGTERM until the load finishes; the timeout must actually bound it.
  const result = spawnSync(command, argv, { encoding: 'utf8', timeout: remaining(), killSignal: 'SIGKILL' });
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') {
      throw new Error(`pi check timed out after ${((Date.now() - startedAt) / 1000).toFixed(1)}s in pi ${args.join(' ')}; raise OV_SUPERAGENT_PI_CHECK_MS on a slow or cold machine`);
    }
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`pi ${args.join(' ')} failed (exit ${result.status}): ${String(result.stderr || result.stdout || '').trim()}`);
  }
  return result.stdout;
}

// Both probes share one budget: a cold machine pays the module load once, and the
// daemon allows each probe its own start timeout, so the sum is what a start can
// actually cost.
assertPiVersion(probe(['--version']));
assertPiHelp(probe(['-ne', '--help']));
process.stdout.write(`Managed Pi ${PI_VERSION} is ready.\n`);
