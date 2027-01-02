// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../console/', import.meta.url);

test('pages use the console select, one disclosure marker and the real agent name', async () => {
  const files = (await readdir(root)).filter((name) => name.endsWith('.js') && name !== 'en.js');
  for (const file of files) {
    const source = await readFile(new URL(file, root), 'utf8');
    assert.doesNotMatch(source, /h\((['"])(?:select|datalist)\1/, `${file}: use select.js`);
    assert.doesNotMatch(source, /(['"])[▸▾▼▶]\1/, `${file}: summaries get their chevron from console.css`);
    // The new-instance form may suggest a name. Everywhere else the name comes from the instance.
    if (file !== 'instance-new.js') assert.doesNotMatch(source, /Vika/, `${file}: name the configured agent`);
  }
  const css = await readFile(new URL('console.css', root), 'utf8');
  assert.match(css, /:where\(summary\)::before \{\s*content: url\(/);
  assert.match(css, /^:root:lang\(zh\) \{ text-autospace: normal;/m, 'set on the root, so code, logs and inputs can opt out');
});
