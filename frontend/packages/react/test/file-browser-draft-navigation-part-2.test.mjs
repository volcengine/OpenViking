import {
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
} from './file-browser-draft-navigation-fixture.mjs';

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
      document.querySelector('.ov-notification__content').textContent,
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
      onNavigate: ({ uri: uri }) => uriChanges.push(uri),
      slots: { dashboard: () => 'Custom dashboard draft' },
      editing: {
        confirmLeave: () =>
          guard
            ? new Promise((resolve) => {
                resolveLeave = resolve;
              })
            : true,
      },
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
