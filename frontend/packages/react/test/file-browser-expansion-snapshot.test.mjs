import {
  ALPHA,
  ARCHIVE,
  ARCHIVED_FILE,
  BETA,
  CURRENT_FILE,
  LATER,
  LATER_FILE,
  NESTED,
  NESTED_FILE,
  ROOT,
  act,
  assert,
  browser,
  deferred,
  expanded,
  listPath,
  listing,
  mount,
  ok,
  recordingFetch,
  row,
  settle,
  test,
  toggle,
} from './file-browser-expansion-snapshot-fixture.mjs';

test('restores multiple saved folders across pages, then saves collapses without clearing the preview', async () => {
  const initial = [ALPHA, BETA, NESTED, ARCHIVE];
  const nested = deferred();
  const fetch = recordingFetch((call) =>
    call.path === listPath && call.uri === NESTED
      ? nested.promise
      : listing(call),
  );
  const snapshots = [];
  const onExpansionSnapshotChange = ({ expandedUris: uris }) =>
    snapshots.push([...uris]);
  const view = await mount(
    browser(fetch, {
      uri: CURRENT_FILE,
      defaultExpansion: { expandedUris: initial, collapsedUris: [] },
      onExpansionSnapshotChange,
    }),
  );
  let saved;
  try {
    assert.ok(
      fetch.calls.some(({ path, uri }) => path === listPath && uri === NESTED),
      'requested the restored nested folder after scanning its parent pages',
    );
    assert.deepEqual(snapshots, []);
    await act(async () => nested.resolve(await ok([{ uri: NESTED_FILE }])));
    await settle();
    assert.deepEqual(new Set(snapshots.at(-1)), new Set(initial));
    assert.equal(
      row(view, CURRENT_FILE)?.getAttribute('aria-selected'),
      'true',
    );
    assert.ok(row(view, NESTED_FILE));
    assert.ok(row(view, ARCHIVED_FILE));
    assert.equal(expanded(view, LATER), 'false');

    await toggle(view, BETA);
    assert.equal(row(view, NESTED), null);
    assert.deepEqual(new Set(snapshots.at(-1)), new Set([ALPHA, ARCHIVE]));
    await toggle(view, ALPHA);
    saved = snapshots.at(-1);
    assert.deepEqual(saved, [ARCHIVE]);
  } finally {
    await view.unmount();
  }

  const reloadedFetch = recordingFetch(listing);
  const element = (uri) =>
    browser(reloadedFetch, {
      uri,
      defaultExpansion: { expandedUris: saved, collapsedUris: [] },
      onExpansionSnapshotChange,
    });
  const reloaded = await mount(element(CURRENT_FILE));
  try {
    assert.equal(expanded(reloaded, ALPHA), 'false');
    assert.equal(expanded(reloaded, BETA), 'false');
    assert.ok(row(reloaded, ARCHIVED_FILE));
    assert.ok(
      reloaded.container.querySelector(
        `[role="tab"][data-key="${CURRENT_FILE}"][aria-selected="true"]`,
      ),
    );

    await reloaded.render(element(LATER_FILE));
    assert.equal(expanded(reloaded, ALPHA), 'false');
    assert.equal(expanded(reloaded, LATER), 'true');
    assert.equal(
      row(reloaded, LATER_FILE)?.getAttribute('aria-selected'),
      'true',
    );
    assert.deepEqual(new Set(snapshots.at(-1)), new Set([ARCHIVE, LATER]));
  } finally {
    await reloaded.unmount();
  }
});

test('an explicit empty snapshot starts with only the root expanded', async () => {
  const fetch = recordingFetch(listing);
  const view = await mount(
    browser(fetch, {
      defaultExpansion: { expandedUris: [], collapsedUris: [] },
    }),
  );
  try {
    assert.equal(expanded(view, BETA), 'false');
    assert.deepEqual(
      fetch.calls.filter(({ path }) => path === listPath).map(({ uri }) => uri),
      [ROOT],
    );
  } finally {
    await view.unmount();
  }
});
