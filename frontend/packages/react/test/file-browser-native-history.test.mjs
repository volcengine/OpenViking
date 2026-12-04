import './helpers/history-viewer-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fixture,
  tree,
  mount,
  rootUri,
  target,
  openAction,
  workflow,
  click,
  button,
  ok,
  settle,
} from './helpers/preview-native-dom.mjs';

test('compile file history uses retained versions and their snapshot paths; language switches preserve the selected revision', async () => {
  const uri = `${target}/doc.md`;
  const fetch = fixture(
    uri,
    false,
    (call) => {
      if (call.path.endsWith('/snapshot/versions'))
        return ok({
          versions: [
            {
              version_id: 'version-2',
              version_number: 2,
              snapshot_id: 'snapshot-2',
              snapshot_path: `${target}/original.md`,
              created_at: 1794268800,
            },
          ],
        });
      if (call.path.endsWith('/snapshot/show'))
        return Promise.resolve(new Response('historical body'));
    },
    [{ to: target }],
  );
  const view = await mount(tree(fetch, uri));
  try {
    await openAction('Version history');
    assert.equal(button('Save snapshot', workflow()), undefined);
    const request = fetch.calls.find(
      (call) =>
        call.path.endsWith('/snapshot/versions') && call.query.limit === '100',
    );
    assert.deepEqual(request.query, { uri, limit: '100' });
    await click(workflow().querySelector('[aria-label="Version 2"]'));
    const show = fetch.calls.find((call) =>
      call.path.endsWith('/snapshot/show'),
    );
    assert.deepEqual(show.query, {
      target_ref: 'snapshot-2',
      path: `${target}/original.md`,
      raw: 'false',
    });
    await click(button('Source', workflow()));
    assert.equal(
      workflow().querySelector('pre').textContent,
      'historical body',
    );
    const count = fetch.calls.length;
    await view.render(tree(fetch, uri, { locale: 'zh-CN' }));
    assert.equal(fetch.calls.length, count);
    assert.equal(
      workflow()
        .querySelector('[aria-label="版本 2"]')
        .getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      workflow().querySelector('pre').textContent,
      'historical body',
    );
  } finally {
    await view.unmount();
  }
});

test('experience history is path-scoped, retryable and never supplies an edit capability', async () => {
  const uri = 'viking://user/alice/memories/experiences/a.md';
  let attempts = 0;
  const fetch = fixture(uri, false, (call) => {
    if (call.path.endsWith('/snapshot/log'))
      return ++attempts === 1
        ? Promise.resolve(new Response('offline', { status: 503 }))
        : ok([
            {
              oid: 'snapshot',
              message: 'Initial experience',
              author: { time_seconds: 1794268800 },
              committer: { time_seconds: 1825804800 },
            },
          ]);
  });
  const view = await mount(tree(fetch, uri, { rootUri: 'viking://' }));
  try {
    assert.equal(view.container.querySelector('[aria-label="Edit"]'), null);
    await openAction('Version history');
    assert.equal(button('Save snapshot', workflow()), undefined);
    assert.ok(workflow().querySelector('[role="alert"]'));
    await click(button('Retry', workflow()));
    assert.equal(
      workflow().querySelector('time')?.dateTime,
      new Date(1825804800000).toISOString(),
    );
    assert.match(workflow().querySelector('time').textContent, /2027/);
    assert.deepEqual(
      fetch.calls.find((call) => call.path.endsWith('/snapshot/log')).query,
      { paths: uri, limit: '500' },
    );
    assert.equal(workflow().querySelector('[role="alert"]'), null);
    await view.render(tree(fetch, `${rootUri}/ordinary.md`));
    await settle();
    assert.equal(workflow(), null);
  } finally {
    await view.unmount();
  }
});

test('Compile directory history renders native log committer dates', async () => {
  const fetch = fixture(
    target,
    true,
    (call) => {
      if (call.path.endsWith('/fs/ls') && call.uri === target)
        return ok([{ uri: `${target}/doc.md`, isDir: false }]);
      if (call.path.endsWith('/snapshot/versions'))
        return Promise.resolve(new Response('', { status: 404 }));
      if (call.path.endsWith('/snapshot/show'))
        return Promise.resolve(new Response('historical body'));
      return call.path.endsWith('/snapshot/log')
        ? ok([
            {
              oid: 'directory-snapshot',
              message: 'Compile directory',
              author: { time_seconds: 1794268800 },
              committer: { time_seconds: 1825804800 },
            },
          ])
        : undefined;
    },
    [{ to: target }],
  );
  const view = await mount(tree(fetch, target));
  try {
    await openAction('Version history');
    assert.match(
      workflow().querySelector('[aria-label="Select historical version"]')
        .textContent,
      /2027-11-10/,
    );
  } finally {
    await view.unmount();
  }
});

test('directory history uses an illustrated empty state when the directory contains no history files', async () => {
  const fetch = fixture(
    target,
    true,
    (call) => {
      if (call.path.endsWith('/fs/ls') && call.uri === target) {
        return ok([{ uri: `${target}/image.png`, isDir: false }]);
      }
    },
    [{ to: target }],
  );
  const view = await mount(tree(fetch, target));
  try {
    await openAction('Version history');
    const empty = workflow().querySelector('[data-illustration="tray"]');
    assert.match(empty?.textContent ?? '', /No version history yet/);
    assert.equal(workflow().querySelector('[role="alert"]'), null);
    assert.equal(
      fetch.calls.some((call) => call.path.includes('/snapshot/')),
      false,
    );
  } finally {
    await view.unmount();
  }
});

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
