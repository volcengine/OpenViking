// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { settingsModels } from '../src/settings-models.mjs';

describe('OMP settings model catalogue', () => {
  it('discovers models through the configured OMP launcher', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-omp-models-'));
    try {
      const bin = path.join(root, 'omp-launch');
      fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "models" ] && [ "$2" = "--json" ] && [ "$3" = "--no-extensions" ]; then
  printf '%s\\n' '{"models":[{"provider":"stepfun","kind":"chat","id":"step-5","selector":"stepfun/step-5","thinking":["low","medium","high"]},{"provider":"stepfun","kind":"chat","id":"step-3.7-flash","selector":"stepfun/step-3.7-flash","thinking":[]}]}'
else
  printf 'ambient extensions executed\\n' >&2
  exit 1
fi
`, { mode: 0o755 });
      const snapshot = { runtime: 'codex', model: '', effort: '' };
      const started = Date.now();
      const first = await settingsModels(snapshot, ['omp'], { ompBin: bin });
      assert.ok(Date.now() - started < 1_000, 'a cold OMP catalogue must not delay the settings card');
      assert.deepEqual(first.catalogs.omp, [], 'no invented default is selectable before discovery');
      let discovered;
      for (let attempt = 0; attempt < 40; attempt++) {
        await delay(25);
        discovered = await settingsModels(snapshot, ['omp'], { ompBin: bin });
        if (discovered.catalogs.omp.some(({ id }) => id === 'stepfun/step-5')) break;
      }
      assert.deepEqual(discovered.catalogs.omp.map(({ id }) => id), [
        'stepfun/step-5', 'stepfun/step-3.7-flash',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
