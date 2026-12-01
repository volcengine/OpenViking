import assert from 'node:assert/strict';
import test from 'node:test';
import { useState } from 'react';
import {
  act,
  button,
  click,
  fixture,
  h,
  mount,
  ok,
  rootUri,
  settle,
  target,
  tree,
} from './helpers/preview-native-dom.mjs';
import { waitForEditor } from './helpers/preview-editor-dom.mjs';
import {
  body,
  documentBody,
  pending,
} from './helpers/wiki-conflict-editor-dom.mjs';

const directory = `${target}/nested`;
const file = `${directory}/approvals.md`;

async function mountDirectory(fileAccess) {
  const fetch = fixture(
    target,
    true,
    ({ body: search, path, uri }) => {
      if (path.endsWith('/fs/ls')) {
        if (uri === rootUri)
          return ok([
            { uri: target, isDir: true, tags: ['compile_target=true'] },
          ]);
        if (uri === target) return ok([{ uri: directory, isDir: true }]);
        if (uri === directory)
          return ok([{ uri: file, isDir: false, tags: ['has_conflict=true'] }]);
      }
      if (path.endsWith('/fs/stat') && uri === file)
        return ok({ isDir: false, access: fileAccess });
      if (path.endsWith('/search/find'))
        return ok({
          resources:
            search.target_uri === target || search.target_uri === directory
              ? [{ uri: file, level: 2 }]
              : [],
        });
      if (path.endsWith('/content/read') && uri === file)
        return ok(
          `${documentBody}\n<!-- CONFLICTS_CONTENT\n${JSON.stringify(pending)}\n-->`,
        );
    },
    [{ to: target }],
  );
  function Browser() {
    const [uri, setUri] = useState(target);
    return tree(fetch, uri, {
      acl: true,
      defaultExpandedUri: target,
      onUriChange: setUri,
    });
  }
  const view = await mount(h(Browser));
  await click(
    view.container.querySelector('[role="tab"][data-key^="dashboard:"]'),
  );
  await settle();
  const repair = () =>
    view.container.querySelector('button[aria-label="Repair: approvals.md"]');
  const fileLink = () =>
    view.container.querySelector('.ov-wiki-dashboard__link');
  return { view, fetch, repair, fileLink };
}

test('a Wiki directory repair opens the selected file directly with its pending text highlighted', async () => {
  const { view, fetch, repair } = await mountDirectory('write');
  try {
    assert.ok(repair());
    await click(repair());
    const editor = await waitForEditor(view.container);
    assert.deepEqual(
      [...editor.querySelectorAll('.ov-file-preview__annotation-line')].map(
        (line) => line.textContent,
      ),
      [body],
    );
    assert.equal(
      view.container
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('data-key'),
      file,
    );
    await click(button('Cancel', view.container));
    assert.equal(view.container.querySelector('.cm-content'), null);
    assert.equal(fetch.countOf('/api/v1/content/write'), 0);
  } finally {
    await view.unmount();
  }
});

test('a read-only file refuses directory repair and its name still opens the file dashboard', async () => {
  const { view, fetch, repair, fileLink } = await mountDirectory('read');
  try {
    assert.ok(repair());
    await click(repair());
    assert.match(document.body.textContent, /You cannot edit this file\./);
    assert.ok(repair());
    assert.equal(view.container.querySelector('.cm-content'), null);
    await act(async () => fileLink().click());
    await settle();
    assert.equal(
      view.container
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('data-key'),
      `dashboard:${file}`,
    );
    assert.equal(view.container.querySelector('.cm-content'), null);
    assert.equal(fetch.countOf('/api/v1/content/write'), 0);
  } finally {
    await view.unmount();
  }
});
