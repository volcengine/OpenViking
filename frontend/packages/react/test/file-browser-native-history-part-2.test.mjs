import {
  assert,
  button,
  click,
  fixture,
  mount,
  ok,
  openAction,
  target,
  test,
  tree,
  workflow,
} from './file-browser-native-history-fixture.mjs';

for (const versionsFail of [false, true]) {
  test(`directory history displays ${versionsFail ? 'a retryable error' : 'an empty state'} when a file has no versions`, async () => {
    let failed = versionsFail;
    const fetch = fixture(
      target,
      true,
      (call) => {
        if (call.path.endsWith('/fs/ls') && call.uri === target)
          return ok([{ uri: `${target}/doc.md`, isDir: false }]);
        if (call.path.endsWith('/snapshot/versions') && failed)
          return Promise.resolve(new Response('offline', { status: 503 }));
      },
      [{ to: target }],
    );
    const view = await mount(tree(fetch, target));
    try {
      await openAction('Version history');
      if (failed) {
        assert.ok(workflow().querySelector('[role="alert"]'));
        failed = false;
        await click(button('Retry', workflow()));
      }
      assert.match(workflow().textContent, /No version history yet/);
      assert.equal(workflow().querySelector('[aria-busy="true"]'), null);
      assert.equal(
        fetch.calls.some((call) => call.path.endsWith('/snapshot/show')),
        false,
      );
    } finally {
      await view.unmount();
    }
  });
}
