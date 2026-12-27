import {
  assert,
  failure,
  fixture,
  mount,
  ok,
  settle,
  test,
  tree,
} from './file-browser-acl-fixture.mjs';

test('ACL is opt-in and a 403 does not invent an effective read or write level', async () => {
  const fetch = fixture((call) =>
    call.path.endsWith('/fs/stat')
      ? ok({ isDir: true })
      : call.path.endsWith('/acl')
        ? failure()
        : undefined,
  );
  const view = await mount(tree(fetch, { acl: false }));
  try {
    assert.equal(fetch.countOf('/api/v1/acl'), 0);
    await view.render(tree(fetch, { acl: true }, { userId: 'default' }));
    await settle();
    assert.ok(fetch.countOf('/api/v1/acl') > 0);
    assert.equal(
      Boolean(document.querySelector('.ov-file-browser-acl__manage')),
      false,
    );
    assert.equal(
      Boolean(document.querySelector('.ov-file-browser-acl__tag')),
      false,
    );
  } finally {
    await view.unmount();
  }
});
