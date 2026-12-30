import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, createRef } from 'react';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';
import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';
import { command } from './helpers/file-browser-reveal.mjs';

const root = 'viking://~/resources';
const alias = `${root}/a.png`;
const canonical = 'viking://user/default/resources/a.png';
const isHomeLookup = (call) =>
  call.path === '/api/v1/fs/stat' && call.uri === 'viking://~';
const home = () => ok({ uri: 'viking://user/default', isDir: true });
const failure = (status, code) =>
  Response.json(
    { status: 'error', error: { code, message: 'Alias lookup failed' } },
    { status, headers: { 'x-request-id': 'lookup-1' } },
  );

async function browser(lookup, requestOptions) {
  const fetch = recordingFetch((call) => {
    if (isHomeLookup(call)) return lookup(call.init.signal);
    if (call.path === '/api/v1/fs/ls') return ok([{ uri: alias }]);
    if (call.path === '/api/v1/fs/stat')
      return ok({ uri: call.uri, isDir: false });
    return ok('');
  });
  const handle = createRef();
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, ...requestOptions },
      h(FileBrowser, {
        ref: handle,
        rootUri: root,
        slots: { dashboard: null },
      }),
    ),
  );
  return {
    view,
    handle,
    lookups: () => fetch.calls.filter(isHomeLookup).length,
  };
}

const capture = (handle) =>
  handle.current.openResource(canonical).then(
    (result) => ({ result }),
    (error) => ({ error }),
  );

async function openCanonical(handle) {
  let result;
  await act(async () => {
    result = capture(handle);
  });
  await settle();
  return result;
}

test('same-spelling home paths reveal without requesting home identity', async () => {
  const { view, handle, lookups } = await browser(() =>
    failure(500, 'INTERNAL_ERROR'),
  );
  try {
    assert.equal(await command(handle, alias), true);
    assert.equal(lookups(), 0);
  } finally {
    await view.unmount();
  }
});

// The alias is unknown on the first click, and the predicate that decides whether a target
// is inside the root captured its home before awaiting. The value the lookup returns has to
// take part in that same comparison, otherwise the first click is rejected as out-of-root.
//
// 首次点击时别名尚未解析，而判断目标是否在根内的谓词在 await 之前就捕获了 home。查询
// 返回的值必须参与同一次比较，否则首次点击会被判成根外。
test('the first mixed-spelling click resolves the alias and succeeds once', async () => {
  const { view, handle, lookups } = await browser(home);
  try {
    assert.deepEqual(await openCanonical(handle), { result: true });
    assert.equal(lookups(), 1);
  } finally {
    await view.unmount();
  }
});

test('a concrete user root accepts the alias form on the first click', async () => {
  const concreteRoot = 'viking://user/default/resources';
  // The target must be the alias spelling: a concrete target under a concrete root never
  // needs the home lookup, so it would not exercise the reverse direction at all.
  //
  // 目标必须是别名写法：具体 URI 对具体根永远不需要 home 查询，覆盖不到反向解析。
  const fetch = recordingFetch((call) => {
    if (isHomeLookup(call)) return home();
    if (call.path === '/api/v1/fs/ls') return ok([{ uri: alias }]);
    if (call.path === '/api/v1/fs/stat')
      return ok({ uri: call.uri, isDir: false });
    return ok('');
  });
  const handle = createRef();
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch },
      h(FileBrowser, {
        ref: handle,
        rootUri: concreteRoot,
        slots: { dashboard: null },
      }),
    ),
  );
  try {
    assert.equal(await command(handle, alias), true);
    assert.equal(fetch.calls.filter(isHomeLookup).length, 1);
  } finally {
    await view.unmount();
  }
});

for (const mode of ['superseded', 'caller cancelled', 'caller timeout']) {
  test(`a ${mode} home lookup does not lose its termination semantics`, async () => {
    const controller = new AbortController();
    let lookupSignal;
    const { view, handle } = await browser(
      (signal) => {
        lookupSignal = signal;
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
      },
      { signal: controller.signal },
    );
    try {
      let pending;
      await act(async () => {
        pending = capture(handle);
      });
      await settle();
      assert.ok(lookupSignal);
      if (mode === 'superseded') {
        assert.equal(await command(handle, alias), true);
        assert.deepEqual(await pending, { result: false });
      } else if (mode === 'caller timeout') {
        const timeout = new DOMException(
          'Navigation timed out',
          'TimeoutError',
        );
        await act(async () => controller.abort(timeout));
        assert.equal((await pending).error, timeout);
      } else {
        await act(async () => controller.abort());
        assert.deepEqual(await pending, { result: false });
      }
      assert.equal(lookupSignal.aborted, true);
    } finally {
      await view.unmount();
    }
  });
}

test('a new controlled URI cancels the outstanding home alias navigation', async () => {
  const next = `${root}/next.png`;
  const seen = [];
  let finishLookup;
  const fetch = recordingFetch((call) => {
    if (isHomeLookup(call)) {
      return new Promise((resolve) => {
        finishLookup = resolve;
      });
    }
    if (call.path === '/api/v1/fs/ls')
      return ok([{ uri: alias }, { uri: next }]);
    if (call.path === '/api/v1/fs/stat')
      return ok({ uri: call.uri, isDir: false });
    return ok('');
  });
  const handle = createRef();
  const render = (uri) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(FileBrowser, {
        ref: handle,
        rootUri: root,
        uri,
        slots: { dashboard: null },
        onNavigate: ({ uri: value }) => seen.push(value),
      }),
    );
  const view = await mount(render(alias));
  try {
    let pending;
    await act(async () => {
      pending = capture(handle);
    });
    await settle();
    assert.ok(finishLookup);
    await view.render(render(next));
    await act(async () => finishLookup(home()));
    await settle();
    assert.deepEqual(await pending, { result: false });
    assert.deepEqual(seen, []);
  } finally {
    await view.unmount();
  }
});
