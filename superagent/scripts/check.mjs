// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';

function check(command, flag, patterns) {
  for (const pattern of patterns) {
    const files = globSync(pattern);
    if (!files.length) throw new Error(`No files matched ${pattern}`);
    for (const file of files) {
      const { status, error } = spawnSync(command, [flag, file], { stdio: 'inherit' });
      if (error) throw error;
      if (status !== 0) process.exit(status ?? 1);
    }
  }
}

// A release is built from committed files (git archive). A committed
// node_modules or symlink ships a path from whoever committed it.
const tracked = spawnSync('git', ['ls-files', '-s', '--', '.'], { encoding: 'utf8' });
if (tracked.status === 0) {
  const bad = tracked.stdout.split('\n').filter(Boolean)
    .map((line) => ({ mode: line.split(' ')[0], file: line.split('\t')[1] }))
    .filter(({ mode, file }) => mode === '120000' || /(^|\/)node_modules(\/|$)/.test(file));
  if (bad.length) {
    console.error(`Committed symlinks or node_modules are not allowed:\n${bad.map(({ file }) => `  ${file}`).join('\n')}`);
    process.exit(1);
  }
}

if (process.platform === 'win32') {
  console.log('Skipping POSIX shell syntax checks on Windows.');
} else {
  check('sh', '-n', ['scripts/*.sh', 'bin/pm2', 'tests/a2a/scripts/*.sh']);
}

check(process.execPath, '--check', [
  'scripts/*.mjs', 'scripts/release/*.mjs', 'tests/a2a/scripts/*.mjs',
  'packages/daemon/src/*.mjs', 'packages/daemon/src/runtime/*.mjs', 'packages/daemon/src/runtime/drivers/*.mjs',
  'packages/daemon/src/dsh-bridge/*.mjs', 'packages/daemon/src/dsh-host/*.mjs',
  'packages/daemon/src/platform/*.mjs',
  'packages/daemon/src/actions/*.mjs', 'packages/daemon/src/connectors/*.mjs',
  'packages/daemon/src/extensions/*.mjs', 'packages/daemon/src/meeting/*.mjs', 'packages/daemon/src/lark-meeting/*.mjs',
  'packages/daemon/src/qq/*.mjs', 'packages/daemon/src/telegram/*.mjs',
  'packages/daemon/src/slack/*.mjs', 'packages/daemon/src/onebot/*.mjs', 'packages/daemon/src/weixin/*.mjs',
  'packages/daemon/src/email/*.mjs', 'packages/daemon/scripts/*.mjs',
  'packages/console/src/*.mjs', 'packages/console/src/console/*.mjs', 'packages/console/src/downloader/*.mjs', 'packages/console/console/*.js',
  'packages/cli/src/*.mjs', 'packages/cli/bin/*.mjs',
  'tests/integration/*.mjs', 'tests/integration/support/*.mjs', 'tests/integration/cases/*.mjs', 'tests/integration/rules/cases/*.mjs',
]);
