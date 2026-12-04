import {
  alias,
  assert,
  browser,
  command,
  failure,
  home,
  ok,
  openCanonical,
  test,
} from './file-browser-reveal-alias-errors-fixture.mjs';

for (const [status, code] of [
  [500, 'INTERNAL_ERROR'],
  [401, 'UNAUTHENTICATED'],
  [403, 'PERMISSION_DENIED'],
  [404, 'NOT_FOUND'],
  [504, 'DEADLINE_EXCEEDED'],
]) {
  test(`required home lookup preserves HTTP ${status} and allows retry`, async () => {
    let fail = true;
    const { view, handle } = await browser(() =>
      fail ? failure(status, code) : home(),
    );
    try {
      const { error } = await openCanonical(handle);
      assert.equal(error.name, 'OvClientError');
      assert.equal(error.statusCode, status);
      assert.equal(error.code, code);
      assert.equal(error.message, 'Alias lookup failed');
      assert.equal(error.requestId, 'lookup-1');
      fail = false;
      assert.deepEqual(await openCanonical(handle), { result: true });
    } finally {
      await view.unmount();
    }
  });
}

test('home lookup preserves the client network error and its cause', async () => {
  const cause = new TypeError('Connection unavailable');
  const { view, handle } = await browser(() => {
    throw cause;
  });
  try {
    const { error } = await openCanonical(handle);
    assert.equal(error.code, 'NETWORK_ERROR');
    assert.equal(error.cause, cause);
  } finally {
    await view.unmount();
  }
});

for (const [label, lookup] of [
  ['unsupported URI', () => failure(400, 'UNSUPPORTED_URI')],
  ['unimplemented lookup', () => failure(501, 'UNIMPLEMENTED')],
  ['unchanged alias', () => ok({ uri: 'viking://~', isDir: true })],
]) {
  test(`a gateway reporting ${label} falls back to matching raw URIs`, async () => {
    const { view, handle, lookups } = await browser(lookup);
    try {
      assert.deepEqual(await openCanonical(handle), { result: false });
      assert.equal(await command(handle, alias), true);
      assert.equal(lookups(), 1);
    } finally {
      await view.unmount();
    }
  });
}
