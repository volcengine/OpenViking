import {
  act,
  assert,
  button,
  click,
  current,
  draft,
  next,
  nextRow,
  selected,
  settle,
  setup,
  test,
  waitForEditor,
} from './file-browser-draft-navigation-fixture.mjs';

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
