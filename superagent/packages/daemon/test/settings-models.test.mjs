// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { settingsModels } from '../src/settings-models.mjs';

describe('OMP settings model catalogue', () => {
  it('discovers models through the configured OMP launcher', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-omp-models-'));
    try {
      const bin = path.join(root, 'omp-launch');
      fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "models" ] && [ "$2" = "--json" ]; then
  printf '%s\\n' '{"models":[{"provider":"stepfun","kind":"chat","id":"step-5-preview","selector":"stepfun/step-5-preview","thinking":["low","medium","high"]},{"provider":"stepfun","kind":"chat","id":"step-3.7-flash","selector":"stepfun/step-3.7-flash","thinking":[]}]}'
fi
`, { mode: 0o755 });
      const result = await settingsModels(
        { runtime: 'codex', model: '', effort: '' },
        ['omp'],
        { ompBin: bin },
      );
      assert.deepEqual(result.catalogs.omp.map(({ id }) => id), [
        'stepfun/step-5-preview', 'stepfun/step-3.7-flash',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
