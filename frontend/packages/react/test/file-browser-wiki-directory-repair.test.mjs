import assert from 'node:assert/strict';
import test from 'node:test';
import { createRef, useState } from 'react';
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

async function mountDirectory(fileAccess, openDashboard = true, previewSlots) {
  const browserRef = createRef();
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
      previewSlots,
      ref: browserRef,
      defaultExpandedUri: target,
      onUriChange: setUri,
    });
  }
  const view = await mount(h(Browser));
  if (openDashboard) {
    await click(
      view.container.querySelector('[role="tab"][data-key^="dashboard:"]'),
    );
    await settle();
  }
  const repair = () =>
    view.container.querySelector(
      'button[aria-label="Edit conflict: Approval policy differs"]',
    );
  const fileLink = () =>
    view.container.querySelector('.ov-wiki-dashboard__file-link');
  return { view, fetch, repair, fileLink, browserRef };
}

test('a Wiki directory file opens its dashboard and edits its pending text', async () => {
  const { view, fetch, repair, fileLink } = await mountDirectory('write');
  try {
    await act(async () => fileLink().click());
    await settle();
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

test('a read-only directory file opens the dashboard with editing disabled', async () => {
  const { view, fetch, repair, fileLink } = await mountDirectory('read');
  try {
    await act(async () => fileLink().click());
    await settle();
    assert.ok(repair());
    assert.equal(repair().getAttribute('aria-disabled'), 'true');
    await click(repair());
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

test('opens the dashboard from the resource handle before a different file is loaded', async () => {
  const { view, browserRef } = await mountDirectory('write', false);
  const active = () =>
    view.container
      .querySelector('[role="tab"][aria-selected="true"]')
      ?.getAttribute('data-key');
  try {
    assert.equal(active(), target);
    await act(async () => {
      assert.equal(
        await browserRef.current.openResource(file, {
          view: 'dashboard',
          reveal: false,
        }),
        true,
      );
    });
    await settle();
    assert.equal(active(), `dashboard:${file}`);
    await act(async () => {
      await browserRef.current.openResource(file, { reveal: false });
    });
    await settle();
    assert.equal(active(), file);
  } finally {
    await view.unmount();
  }
});

test('a host dashboard can guard switching to the body of the same file', async () => {
  let draft;
  const { view, browserRef } = await mountDirectory('write', false, {
    requestPreviewTabChange: (proceed) => {
      draft = proceed;
    },
  });
  try {
    await act(async () => {
      await browserRef.current.openResource(file, {
        view: 'dashboard',
        reveal: false,
      });
    });
    await settle();
    const active = () =>
      view.container
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('data-key');
    assert.equal(active(), `dashboard:${file}`);

    await click(
      view.container.querySelector(`[role="tab"][data-key="${file}"]`),
    );
    assert.equal(active(), `dashboard:${file}`);
    assert.equal(typeof draft, 'function');
    await act(async () => draft());
    assert.equal(active(), file);
  } finally {
    await view.unmount();
  }
});
