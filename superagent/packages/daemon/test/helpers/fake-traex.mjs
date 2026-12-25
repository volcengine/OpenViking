// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import path from 'node:path';
import { installNodeCommand } from '../fake-executable.mjs';

// A `traex` that answers model/list with `listed` (null: it exits instead)
// and records every other run in `traex.calls`.
export function fakeTraex(dir, listed) {
  return installNodeCommand(dir, 'traex', { commonjs: true, body: `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] !== 'app-server') {
  fs.appendFileSync(${JSON.stringify(path.join(dir, 'traex.calls'))}, JSON.stringify({ argv }) + '\\n');
  process.exit(0);
}
const listed = ${JSON.stringify(listed)};
if (!listed) process.exit(1);
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ id, result: method === 'model/list' ? { data: listed } : {} }) + '\\n');
});
` });
}
