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
      onNavigate: ({ uri: uri }) => uriChanges.push(uri),
    }),
  );
  await click(view.container.querySelector('button[aria-label="Edit"]'));
  await setEditor(await waitForEditor(view.container), draft);
  return { view, ref, uriChanges };
}

export {
  act,
  assert,
  button,
  click,
  createRef,
  current,
  draft,
  fixture,
  mount,
  next,
  nextRow,
  ok,
  rootUri,
  selected,
  setEditor,
  settle,
  setup,
  test,
  tree,
  waitForEditor,
};
