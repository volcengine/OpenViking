import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  initHitlI18n,
  card,
  click,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

test('a selected directory outside the suggestions is echoed when stepping back to it', async () => {
  await initHitlI18n('en');
  const recommended = 'viking://resources/team_wiki';
  const typed = 'viking://resources/my-own-place';
  const fetch = recordingFetch(({ path, uri }) =>
    path === '/api/v1/fs/ls'
      ? ok([{ uri: typed, isDir: true }])
      : ok({ uri, isDir: true }),
  );
  const view = await mountHitl(
    [
      card('compile_target', 'Target', { suggested_value: recommended }),
      card('compile_skill', 'Skill', {
        candidates: [
          { uri: 'viking://system/skills/llm-wiki', label: 'Wiki' },
          { uri: 'viking://system/skills/report', label: 'Report' },
        ],
      }),
    ],
    { fetch },
  );
  try {
    await view.start();
    const selected = () =>
      view.container.querySelector('input[type=radio]:checked');
    const custom = () =>
      view.container.querySelector('.ov-viking-bot__compile-target button');
    assert.equal(selected().value, recommended);
    assert.equal(custom().textContent, 'Custom save location');
    await click(custom());
    await settle();
    const cancelledPicker = document.querySelector(
      '.ov-viking-bot__target-picker',
    );
    await click(
      cancelledPicker.querySelector(
        '[role="treeitem"][aria-label="my-own-place"]',
      ),
    );
    await click(
      cancelledPicker.querySelector(
        '.ov-context-picker__actions button:first-child',
      ),
    );
    assert.equal(document.querySelector('.ov-viking-bot__target-picker'), null);
    assert.equal(selected().value, recommended);
    assert.equal(custom().textContent, 'Custom save location');
    await click(
      view.container.querySelector('.ov-viking-bot__compile-target button'),
    );
    await settle();
    const picker = document.querySelector('.ov-viking-bot__target-picker');
    await click(
      picker.querySelector('[role="treeitem"][aria-label="my-own-place"]'),
    );
    await click(
      picker.querySelector('.ov-context-picker__actions button:last-child'),
    );
    await submit(view);
    await settle();
    // Step back from the skill card to the destination card.
    const previous = [...view.container.querySelectorAll('button')].find(
      (node) => node.textContent === 'Previous',
    );
    await click(previous);
    await settle();
    assert.equal(
      view.container.querySelector('.ov-viking-bot__compile-target button')
        .textContent,
      `Save to ${typed}`,
    );
    assert.equal(selected(), null);
    await click(view.container.querySelector(`input[value="${recommended}"]`));
    assert.equal(selected().value, recommended);
    assert.equal(custom().textContent, 'Custom save location');
    await click(custom());
    await settle();
    assert.match(
      document.querySelector('.ov-context-picker__selection').textContent,
      /my-own-place/,
    );
    assert.equal(selected().value, recommended);
  } finally {
    await view.unmount();
  }
});
