// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setLanguage } from '../src/i18n.mjs';
import { consentUrl } from '../src/privacy-consent.mjs';
import { larkScopes } from '../src/setup.mjs';

// The page setup links to from the consent question. A release has no docs.
const docs = fileURLToPath(new URL('../../../../docs', import.meta.url));

for (const lang of ['zh', 'en']) {
  test(`the docs page about permissions lists what is asked for, no more and no less (${lang})`, { skip: !fs.existsSync(docs) }, (t) => {
    t.after(() => setLanguage('zh'));
    setLanguage(lang);
    const page = fs.readFileSync(path.join(docs, `${new URL(consentUrl()).pathname}.md`), 'utf8');
    const [agreed, assistant, alone] = [larkScopes(), larkScopes('owner', ['ownerDocs', 'ownerCalendar']), larkScopes('bot')];

    // The full list: the permissions to act as the owner, then the bot's own.
    const lists = [...page.matchAll(/<details>\n<summary><b>(.*?)<\/b><\/summary>\n([\s\S]*?)<\/details>/g)];
    assert.equal(lists.length, 3);
    // To import in the developer console, for an app setup did not make.
    const { tenant, user } = JSON.parse(lists.shift()[2].match(/```json\n([\s\S]*?)```/)[1]).scopes;
    assert.deepEqual([tenant.sort(), user.sort()], [[...agreed.tenant].sort(), [...agreed.user].sort()]);
    for (const [index, scopes] of [agreed.user, agreed.tenant].entries()) {
      const [, title, list] = lists[index];
      const groups = list.trim().split('\n').map((line) => ({ said: Number(line.match(/\*\*\s?[（(](\d+)/)[1]), names: [...line.matchAll(/`([^`]+)`/g)].map(([, name]) => name) }));
      assert.deepEqual(groups.flatMap(({ names }) => names).sort(), [...scopes].sort());
      assert.deepEqual(groups.map(({ said }) => said), groups.map(({ names }) => names.length));
      assert.equal(Number(title.match(/\d+/)[0]), scopes.length);
    }
    // The table of the answers: how many of each kind an answer asks for.
    const rows = page.split('\n').filter((line) => /^\| (同意|不同意|Agree|Do not agree)[^|]*\| \d/.test(line));
    assert.deepEqual(rows.map((row) => row.split('|').slice(2, 4).map((cell) => Number(cell.match(/\d+/)?.[0] ?? 0))),
      [agreed, assistant, alone].map(({ tenant, user }) => [tenant.length, user.length]));
  });
}
