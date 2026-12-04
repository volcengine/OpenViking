import assert from 'node:assert/strict';
import test from 'node:test';
import { act, button, click, settle } from './helpers/preview-native-dom.mjs';
import { deferred } from './helpers/module-dom.mjs';
import { setEditor, waitForEditor } from './helpers/preview-editor-dom.mjs';
import {
  documentBody,
  file,
  fixed,
  mountWikiFile,
  pending,
} from './helpers/wiki-conflict-editor-dom.mjs';

test('saving a conflict repairs only the selected record and returns to the dashboard', async () => {
  const second = {
    ...pending,
    problem_description: 'Another pending conflict',
  };
  const metadata = `${JSON.stringify(pending)},${JSON.stringify(second)},${JSON.stringify(fixed)}`;
  const { view, fetch, openDashboard, pencil, activeTab } = await mountWikiFile(
    undefined,
    undefined,
    undefined,
    `${documentBody}\n<!-- CONFLICTS_CONTENT\n${metadata}\n-->`,
  );
  try {
    await openDashboard();
    await click(pencil());
    await setEditor(
      await waitForEditor(view.container),
      'The process requires three approvals.',
    );
    await click(button('Save', view.container));
    await settle();
    assert.equal(activeTab(), `dashboard:${file}`);
    assert.equal(view.container.querySelector('.cm-content'), null);
    const write = fetch.calls.find(({ path }) =>
      path.endsWith('/content/write'),
    );
    const saved = JSON.parse(
      `[${write.body.content.split('CONFLICTS_CONTENT')[1].split('-->')[0]}]`,
    );
    assert.equal(saved[0].state, 'fixed');
    assert.equal(saved[0].resolution_basis, '人工修复');
    assert.ok(saved[0].fix_time >= pending.begin_time);
    assert.deepEqual(saved.slice(1), [second, fixed]);
    const row = [...view.container.querySelectorAll('article')].find((item) =>
      item.textContent.includes(pending.problem_description),
    );
    assert.match(row.textContent, /Fixed/);
    assert.ok(row.querySelector('button[aria-label="Repair history"]'));
    assert.equal(
      row.querySelector('button[aria-label^="Edit conflict:"]'),
      null,
    );
  } finally {
    await view.unmount();
  }
});

test('a failed conflict save retains its draft and stays in the editor', async () => {
  const failing = deferred();
  const fixture = await mountWikiFile(undefined, undefined, failing.promise);
  try {
    await fixture.openDashboard();
    await click(fixture.pencil());
    const editor = await waitForEditor(fixture.view.container);
    await setEditor(editor, 'The process requires three approvals.');
    await click(button('Save', fixture.view.container));
    await act(async () =>
      failing.resolve(new Response('Write failed', { status: 500 })),
    );
    await settle();
    assert.equal(fixture.activeTab(), file);
    assert.equal(editor.textContent.includes('three approvals'), true);
    assert.ok(fixture.view.container.querySelector('.cm-content'));
  } finally {
    await fixture.view.unmount();
  }
});

test('leaving conflict editing through the tree clears the repair for the next ordinary save', async () => {
  const fixture = await mountWikiFile();
  try {
    await fixture.openDashboard();
    await click(fixture.pencil());
    await setEditor(
      await waitForEditor(fixture.view.container),
      'Abandoned conflict repair.',
    );
    await fixture.openDashboard();
    await click(button('Discard and leave'));
    assert.equal(fixture.activeTab(), `dashboard:${file}`);
    await click(
      fixture.view.container.querySelector(`[role="tab"][data-key="${file}"]`),
    );
    await click(
      fixture.view.container.querySelector('button[aria-label="Edit"]'),
    );
    await setEditor(
      await waitForEditor(fixture.view.container),
      'Ordinary body edit.',
    );
    await click(button('Save', fixture.view.container));
    await settle();
    const write = fixture.fetch.calls.find(({ path }) =>
      path.endsWith('/content/write'),
    );
    assert.equal(write.body.content, 'Ordinary body edit.');
    assert.equal(write.body.content.includes('"state":"fixed"'), false);
  } finally {
    await fixture.view.unmount();
  }
});

test('reordering equal-time equal-text conflicts before editor loading rejects the stale selection', async () => {
  const second = { ...pending, problem_description: 'Different problem' };
  const content = (records) =>
    `${documentBody}\n<!-- CONFLICTS_CONTENT\n${records.map((record) => JSON.stringify(record)).join(',')}\n-->`;
  const fixture = await mountWikiFile(
    undefined,
    undefined,
    undefined,
    content([pending, second, fixed]),
  );
  try {
    await fixture.openDashboard();
    fixture.setContent(content([second, pending, fixed]));
    await click(fixture.pencil());
    await settle();
    assert.equal(fixture.view.container.querySelector('.cm-content'), null);
    assert.equal(fixture.fetch.countOf('/api/v1/content/write'), 0);
    await click(button('Cancel', fixture.view.container));
    await click(
      fixture.view.container.querySelector('button[aria-label="Edit"]'),
    );
    await setEditor(
      await waitForEditor(fixture.view.container),
      'Ordinary edit after a rejected selection.',
    );
    await click(button('Save', fixture.view.container));
    await settle();
    const write = fixture.fetch.calls.find(({ path }) =>
      path.endsWith('/content/write'),
    );
    assert.equal(
      write.body.content,
      'Ordinary edit after a rejected selection.',
    );
  } finally {
    await fixture.view.unmount();
  }
});

for (const [difference, firstFields, secondFields] of [
  ['severity', { severity: 'high' }, { severity: 'low' }],
  ['conflict type', { conflict_type: 'fact' }, { conflict_type: 'opinion' }],
  [
    'unmapped evidence',
    { evidence: { source: 'first' } },
    { evidence: { source: 'second' } },
  ],
]) {
  test(`reordering records differing only in ${difference} before editing never writes another repair`, async () => {
    const first = { ...pending, ...firstFields };
    const second = { ...pending, ...secondFields };
    const content = (records) =>
      `${documentBody}\n<!-- CONFLICTS_CONTENT\n${records.map((record) => JSON.stringify(record)).join(',')}\n-->`;
    const fixture = await mountWikiFile(
      undefined,
      undefined,
      undefined,
      content([first, second, fixed]),
    );
    try {
      await fixture.openDashboard();
      fixture.setContent(content([second, first, fixed]));
      await click(fixture.pencil());
      await settle();
      assert.equal(
        Boolean(fixture.view.container.querySelector('.cm-content')),
        false,
        'A changed raw snapshot must prevent editor loading',
      );
      assert.equal(fixture.fetch.countOf('/api/v1/content/write'), 0);
      assert.ok(button('Cancel', fixture.view.container));
    } finally {
      await fixture.view.unmount();
    }
  });
}

test('a raw evidence change after editor loading blocks the manual save and retains the draft', async () => {
  const content = (evidence) =>
    `${documentBody}\n<!-- CONFLICTS_CONTENT\n${JSON.stringify({ ...pending, evidence })}\n-->`;
  const fixture = await mountWikiFile(
    undefined,
    undefined,
    undefined,
    content('original'),
  );
  try {
    await fixture.openDashboard();
    await click(fixture.pencil());
    const editor = await waitForEditor(fixture.view.container);
    await setEditor(editor, 'The process requires three approvals.');
    fixture.setContent(content('changed'));
    await click(button('Save', fixture.view.container));
    await settle();
    assert.equal(fixture.fetch.countOf('/api/v1/content/write'), 0);
    assert.equal(fixture.activeTab(), file);
    assert.ok(editor.textContent.includes('three approvals'));
  } finally {
    await fixture.view.unmount();
  }
});
