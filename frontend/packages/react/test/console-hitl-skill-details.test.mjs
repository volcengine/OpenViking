import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { key } from './helpers/command-console-dom.mjs';
import { waitForPopup } from './helpers/popup-dom.mjs';
import {
  card,
  click,
  customizeHitl,
  mountHitl,
} from './helpers/console-hitl.mjs';

test('the selected Skill has a details link that opens its SKILL.md', async () => {
  const file = 'viking://system/skills/wiki/SKILL.md';
  // A candidate may name the skill directory; details still open SKILL.md.
  const directory = 'viking://agent/skills/report';
  const opened = [];
  const view = await mountHitl(
    [
      card('compile_skill', 'Skill', {
        suggested_value: directory,
        candidates: [
          { uri: file, label: 'Wiki' },
          { uri: directory, label: 'Report' },
        ],
      }),
    ],
    {
      // SkillField renders only with a client, as in the workbench.
      fetch: async () => Response.json({ status: 'ok', result: [] }),
      onOpenUri: (uri) => opened.push(uri),
    },
  );
  try {
    await view.start();
    await customizeHitl(view);
    const details = view.container.querySelector(
      '.ov-viking-bot__compile-skill-label a',
    );
    assert.equal(details.getAttribute('href'), `${directory}/SKILL.md`);
    await act(async () => details.focus());
    const tooltip = await waitForPopup(
      () => document.getElementById(details.getAttribute('aria-describedby')),
      'Focusing the skill link exposes its full URI',
    );
    assert.equal(tooltip.textContent, details.getAttribute('href'));
    await key(details, 'Escape');
    assert.ok(!tooltip.isConnected);
    assert.ok(document.activeElement === details);
    await click(details);
    assert.deepEqual(opened, [`${directory}/SKILL.md`]);
    assert.equal(view.requests.length, 1);
  } finally {
    await view.unmount();
  }
});
