import {
  ROOT,
  assert,
  mount,
  ok,
  recordingFetch,
  setup,
  test,
} from './query-directory-cache-fixture.mjs';

test('identity changes during query preparation do not report a spurious host cache error', async () => {
  let resolutions = 0;
  const errors = [];
  const fetch = recordingFetch((call) =>
    ok([
      {
        uri: `${ROOT}/${new Headers(call.init.headers).get('X-OpenViking-Account')}`,
        isDir: true,
      },
    ]),
  );
  const state = setup(
    fetch,
    { accountId: async () => (++resolutions === 1 ? 'A' : 'B') },
    (error) => errors.push(error),
  );
  const view = await mount(state.element());
  try {
    assert.equal(errors.length, 0);
    assert.equal(
      state.tree.rows.some((row) => row.uri === `${ROOT}/B`),
      true,
    );
  } finally {
    await view.unmount();
    state.queryClient.clear();
  }
});
