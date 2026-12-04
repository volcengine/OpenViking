import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef } from 'react';
import {
  act,
  button,
  click,
  fixture,
  mount,
  ok,
  rootUri,
  settle,
  tree,
} from './helpers/preview-native-dom.mjs';
import { setEditor, waitForEditor } from './helpers/preview-editor-dom.mjs';

const current = `${rootUri}/current.txt`;
const next = `${rootUri}/next.txt`;
const nextRow = { uri: next, isDir: false };
const draft = 'Unsaved changes';
const selected = (root) =>
  root.querySelector('[role="tab"][aria-selected="true"]')?.dataset.key;

async function setup(nextRows = () => [nextRow]) {
  const ref = createRef();
  const fetch = fixture(current, false, ({ path, uri }) => {
    if (path.endsWith('/fs/ls') && uri === rootUri)
      return ok([{ uri: current, isDir: false }, ...nextRows()]);
    if (path.endsWith('/fs/stat') && uri === next)
      return ok({ isDir: false, access: 'manage' });
    if (path.endsWith('/content/read'))
      return ok(uri === current ? 'Current content' : 'Next content');
  });
  const uriChanges = [];
  const view = await mount(
    tree(fetch, undefined, {
      ref,
      defaultUri: current,
      onUriChange: (uri) => uriChanges.push(uri),
    }),
  );
  await click(view.container.querySelector('button[aria-label="Edit"]'));
  await setEditor(await waitForEditor(view.container), draft);
  return { view, ref, uriChanges };
}

test('tree navigation waits for a dirty preview and Escape keeps the draft', async () => {
  const { view, uriChanges } = await setup();
  const row = () =>
    view.container.querySelector(`[data-file-tree-row-id="${next}"]`);
  try {
    await click(row());
    await act(async () =>
      button('Keep editing').dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );
    assert.deepEqual(uriChanges, []);
    assert.equal(selected(view.container), current);
    assert.equal((await waitForEditor(view.container)).textContent, draft);

    await click(row());
    await click(button('Discard and leave'));
    assert.deepEqual(uriChanges, [next]);
    assert.equal(selected(view.container), next);
    assert.equal(view.container.querySelector('.cm-content') === null, true);
  } finally {
    await view.unmount();
  }
});

test('the imperative open resolves only for the confirmed dirty navigation', async () => {
  const { view, ref, uriChanges } = await setup();
  const open = () => ref.current.openResource(next, { reveal: false });
  try {
    let first;
    await act(async () => {
      first = open();
    });
    assert.equal(await open(), false);
    await click(button('Keep editing'));
    assert.equal(await first, false);
    assert.deepEqual(uriChanges, []);

    let confirmed;
    await act(async () => {
      confirmed = open();
    });
    await click(button('Discard and leave'));
    assert.equal(await confirmed, true);
    await settle();
    assert.deepEqual(uriChanges, [next]);
    assert.equal(selected(view.container), next);
  } finally {
    await view.unmount();
  }
});

test('a tree refresh can remove the destination before a dirty navigation is confirmed', async () => {
  let available = true;
  const { view, uriChanges } = await setup(() => (available ? [nextRow] : []));
  const row = () =>
    view.container.querySelector(`[data-file-tree-row-id="${next}"]`);
  try {
    await click(row());
    available = false;
    await click(view.container.querySelector('[aria-label="Refresh"]'));
    assert.equal(row(), null);
    await click(button('Discard and leave'));
    assert.deepEqual(uriChanges, []);
    assert.equal(selected(view.container), current);
    assert.equal((await waitForEditor(view.container)).textContent, draft);
  } finally {
    await view.unmount();
  }
});

test('a tree refresh can remove the dashboard action before navigation is confirmed', async () => {
  let hasWiki = true;
  const { view, uriChanges } = await setup(() => [
    { ...nextRow, tags: hasWiki ? ['compile_target=true'] : [] },
  ]);
  const dashboard = () =>
    view.container.querySelector(
      `[data-file-tree-row-id="${next}"] .ov-file-browser__dashboard`,
    );
  try {
    await click(dashboard());
    hasWiki = false;
    await click(view.container.querySelector('[aria-label="Refresh"]'));
    assert.equal(dashboard(), null);
    await click(button('Discard and leave'));
    assert.deepEqual(uriChanges, []);
    assert.equal(selected(view.container), current);
    assert.equal((await waitForEditor(view.container)).textContent, draft);
  } finally {
    await view.unmount();
  }
});

test('an external save while editing keeps the draft and sends no replacement', async () => {
  let content = 'original file';
  const fetch = fixture(current, false, ({ path, uri }) =>
    path.endsWith('/content/read') && uri === current ? ok(content) : undefined,
  );
  const view = await mount(tree(fetch, current));
  try {
    await click(view.container.querySelector('button[aria-label="Edit"]'));
    await setEditor(await waitForEditor(view.container), draft);
    content = 'saved by another editor';
    await click(button('Save', view.container));
    await settle();
    assert.equal(fetch.countOf('/api/v1/content/write'), 0);
    assert.match(
      view.container.textContent,
      /file changed while you were editing/i,
    );
    assert.equal((await waitForEditor(view.container)).textContent, draft);
  } finally {
    await view.unmount();
  }
});

test('a host Wiki draft remains mounted when a cross-file selection is cancelled', async () => {
  const ref = createRef();
  const uriChanges = [];
  let resolveLeave;
  let guard = false;
  const target = { to: current };
  const fetch = fixture(
    current,
    false,
    ({ path, uri }) => {
      if (path.endsWith('/fs/ls') && uri === rootUri)
        return ok([
          { uri: current, isDir: false, tags: ['compile_target=true'] },
          nextRow,
        ]);
      if (path.endsWith('/fs/stat') && [next, current].includes(uri))
        return ok({ isDir: false, access: 'manage' });
      return undefined;
    },
    [target],
  );
  const view = await mount(
    tree(fetch, current, {
      ref,
      onUriChange: (uri) => uriChanges.push(uri),
      renderDashboard: () => 'Custom dashboard draft',
      confirmResourceLeave: () =>
        guard
          ? new Promise((resolve) => {
              resolveLeave = resolve;
            })
          : true,
    }),
  );
  try {
    await act(async () => {
      await ref.current.openResource(current, {
        view: 'dashboard',
        reveal: false,
      });
    });
    await settle();
    assert.match(view.container.textContent, /Custom dashboard draft/);
    guard = true;
    await click(
      view.container.querySelector(`[data-file-tree-row-id="${next}"]`),
    );
    assert.equal(selected(view.container), `dashboard:${current}`);
    assert.equal(typeof resolveLeave, 'function');
    await act(async () => resolveLeave(false));
    assert.equal(selected(view.container), `dashboard:${current}`);
    assert.deepEqual(uriChanges, []);
  } finally {
    await view.unmount();
  }
});
