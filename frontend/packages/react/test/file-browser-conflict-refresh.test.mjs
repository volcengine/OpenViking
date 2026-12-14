import assert from 'node:assert/strict';
import test from 'node:test';
import {
  act,
  button,
  fixture,
  tree,
  mount,
  target,
  rootUri,
  ok,
  click,
  settle,
} from './helpers/preview-native-dom.mjs';
import { deferred } from './helpers/module-dom.mjs';
import { setEditor, waitForEditor } from './helpers/preview-editor-dom.mjs';

test('a fresh empty conflict index clears an older positive registry count', async () => {
  let conflicted = true;
  const fetch = fixture(
    target,
    true,
    ({ path, uri, query }) => {
      if (!path.endsWith('/fs/ls')) return;
      if (uri === rootUri)
        return ok([
          { uri: target, isDir: true, tags: ['compile_target=true'] },
        ]);
      if (query.tags && !conflicted) return ok([]);
      return ok([
        {
          uri: `${target}/file.md`,
          tags: [conflicted ? 'has_conflict=true' : 'has_conflict=false'],
        },
      ]);
    },
    [{ to: target, conflicts_num: 1 }],
  );
  const view = await mount(tree(fetch, target));
  const root = () =>
    [...view.container.querySelectorAll('[role="treeitem"]')].find(
      (node) =>
        node.querySelector('.ov-file-tree__label')?.textContent === 'wiki',
    );
  const marker = () =>
    root().querySelector('[aria-label="View pending Wiki conflicts"]');
  try {
    assert.ok(marker());
    await click(marker());
    assert.equal(fetch.countOf('/api/v1/compile/configs'), 1);
    conflicted = false;
    await click(view.container.querySelector('[aria-label="Refresh"]'));
    assert.equal(fetch.countOf('/api/v1/compile/configs'), 2);
    assert.equal(Boolean(marker()), false);
  } finally {
    await view.unmount();
  }
});

test('Wiki saving refreshes directory markers when the native index task completes', async () => {
  const file = `${target}/file.md`;
  const indexTask = deferred();
  const taskId = 'wiki-content-write';
  let indexed = false;
  const fetch = fixture(file, false, ({ path, uri }) => {
    if (path.endsWith('/fs/ls')) {
      if (uri === rootUri)
        return ok([
          { uri: target, isDir: true, tags: ['compile_target=true'] },
        ]);
      if (uri === target)
        return ok([
          { uri: file, isDir: false, tags: [`has_conflict=${!indexed}`] },
        ]);
      return ok([]);
    }
    if (path.endsWith('/search/find'))
      return ok({ resources: indexed ? [] : [{ uri: file, level: 2 }] });
    if (path.endsWith('/content/read')) return ok('Review policy.');
    if (path.endsWith('/content/write'))
      return ok({ task_id: taskId, vector_status: 'queued' });
    if (path.endsWith(`/tasks/${taskId}`)) return indexTask.promise;
  });
  const view = await mount(
    tree(fetch, file, { defaultExpandedPathUri: target }),
  );
  const marker = () =>
    view.container.querySelector(
      `[data-file-tree-row-id="${file}"] [aria-label="View pending Wiki conflicts"]`,
    );
  try {
    assert.ok(marker());
    await click(view.container.querySelector('button[aria-label="Edit"]'));
    await setEditor(
      await waitForEditor(view.container),
      'Review policy updated.',
    );
    await click(button('Save', view.container));
    await settle();
    assert.equal(fetch.countOf(`/api/v1/tasks/${taskId}`), 1);
    assert.ok(marker(), 'index still reflects the previous tags');
    indexed = true;
    await act(async () =>
      indexTask.resolve(await ok({ task_id: taskId, status: 'completed' })),
    );
    await settle();
    assert.equal(marker(), null);
  } finally {
    await view.unmount();
  }
});
