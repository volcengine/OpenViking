// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  legacyLarkCliConfigDirs,
  migrateLarkCliProfiles,
  superagentLarkCliConfigDir,
} from '../src/lark-home.mjs';

function config(dir, apps) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apps }, null, 2));
}

test('the dedicated lark-cli home stays separate from the operator config', () => {
  const home = path.join(path.sep, 'home', 'me');
  const env = { HOME: home, LARKSUITE_CLI_CONFIG_DIR: path.join(home, '.config', 'lark-cli') };
  assert.equal(superagentLarkCliConfigDir(env), path.join(home, '.ov-superagent', 'lark-cli'));
  assert.deepEqual(legacyLarkCliConfigDirs(env), [path.resolve(home, '.config', 'lark-cli')]);
});

test('migrates only the named profiles and keeps other apps out', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-lark-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const legacy = path.join(home, '.config', 'lark-cli');
  config(legacy, [
    { name: 'superagent-primary', appId: 'cli_superagent', appSecret: 'secret', users: [] },
    { name: 'daily', appId: 'cli_daily', appSecret: 'daily-secret', users: [] },
  ]);
  const env = { HOME: home, LARKSUITE_CLI_CONFIG_DIR: legacy };

  assert.deepEqual(migrateLarkCliProfiles(['superagent-primary', 'superagent-missing'], { env }), {
    migrated: ['superagent-primary'],
    missing: ['superagent-missing'],
  });

  const owned = superagentLarkCliConfigDir(env);
  const migrated = JSON.parse(fs.readFileSync(path.join(owned, 'config.json'), 'utf8'));
  assert.deepEqual(migrated.apps.map(app => app.name), ['superagent-primary']);

  // A second run is a no-op and does not duplicate the profile.
  assert.deepEqual(migrateLarkCliProfiles(['superagent-primary'], { env }), {
    migrated: [],
    missing: [],
  });
});

test('merges into an existing dedicated config without dropping its apps', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-lark-merge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const legacy = path.join(home, '.config', 'lark-cli');
  config(legacy, [{ name: 'superagent-beta', appId: 'cli_beta', appSecret: 'beta-secret', users: [] }]);
  const env = { HOME: home, LARKSUITE_CLI_CONFIG_DIR: legacy };
  config(superagentLarkCliConfigDir(env), [
    { name: 'superagent-primary', appId: 'cli_primary', appSecret: 'primary-secret', users: [] },
  ]);

  assert.deepEqual(migrateLarkCliProfiles(['superagent-primary', 'superagent-beta'], { env }), {
    migrated: ['superagent-beta'],
    missing: [],
  });
  const owned = JSON.parse(fs.readFileSync(path.join(superagentLarkCliConfigDir(env), 'config.json'), 'utf8'));
  assert.deepEqual(owned.apps.map(app => app.name).sort(), ['superagent-beta', 'superagent-primary']);
});
