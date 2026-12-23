import {
  ALPHA,
  BETA,
  NESTED,
  NESTED_FILE,
  QueryClient,
  act,
  assert,
  browser,
  createRef,
  expanded,
  listPath,
  listing,
  mount,
  recordingFetch,
  row,
  settle,
  test,
} from './file-browser-expansion-snapshot-fixture.mjs';

test('preserves a saved nested expansion when a later listing page fails', async () => {
  const initial = [BETA, NESTED];
  const snapshots = [];
  let saved = initial;
  const open = (fetch) =>
    mount(
      browser(
        fetch,
        {
          defaultExpansion: { expandedUris: saved, collapsedUris: [] },
          onExpansionSnapshotChange: ({ expandedUris: next }) => {
            saved = [...next];
            snapshots.push(saved);
          },
        },
        new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      ),
    );
  const isLaterBetaPage = ({ path, uri, query }) =>
    path === listPath && uri === BETA && Number(query.offset) > 0;
  let unavailable = true;
  const failed = recordingFetch((call) =>
    unavailable && isLaterBetaPage(call)
      ? Promise.resolve(new Response('Listing failed', { status: 500 }))
      : listing(call),
  );
  const view = await open(failed);
  try {
    assert.ok(failed.calls.some(isLaterBetaPage));
    assert.equal(row(view, NESTED), null);
    assert.deepEqual(saved, initial);
    assert.deepEqual(snapshots, []);

    unavailable = false;
    await act(() =>
      row(view, `${BETA}::error`).querySelector('button').click(),
    );
    await settle();
    assert.equal(expanded(view, NESTED), 'true');
    assert.deepEqual(snapshots.at(-1), initial);
  } finally {
    await view.unmount();
  }

  const recovered = recordingFetch(listing);
  const reloaded = await open(recovered);
  try {
    assert.equal(expanded(reloaded, NESTED), 'true');
    assert.ok(row(reloaded, NESTED_FILE));
    assert.deepEqual(snapshots.at(-1), initial);
  } finally {
    await reloaded.unmount();
  }
});

test('reveals an initial controlled resource and refreshes one directory on request', async () => {
  const ref = createRef();
  const fetch = recordingFetch(listing);
  const view = await mount(
    browser(fetch, {
      ref,
      uri: NESTED_FILE,
      defaultExpansion: {
        expandedUris: [ALPHA],
        collapsedUris: [],
        selectedUri: null,
      },
    }),
  );
  try {
    assert.equal(expanded(view, ALPHA), 'true');
    assert.equal(expanded(view, BETA), 'true');
    assert.equal(expanded(view, NESTED), 'true');
    assert.equal(row(view, NESTED_FILE)?.getAttribute('aria-selected'), 'true');

    const afterReveal = fetch.calls.length;
    await act(() => ref.current.refresh(NESTED));
    await settle();
    const afterRefresh = fetch.calls.slice(afterReveal);
    assert.deepEqual(
      afterRefresh.map(({ path, uri }) => [path, uri]),
      [[listPath, NESTED]],
    );
  } finally {
    await view.unmount();
  }
});
