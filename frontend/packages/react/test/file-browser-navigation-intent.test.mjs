import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, createRef } from 'react';
import {
  mount,
  ok,
  recordingFetch,
  settle,
  deferred,
} from './helpers/module-dom.mjs';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';
const root = 'viking://resources',
  a = root + '/alpha.md',
  b = root + '/beta.md';

const pick = (v) =>
  v.container
    .querySelector('[data-file-tree-row-id][aria-selected="true"]')
    ?.getAttribute('data-file-tree-row-id');
async function setup(props = {}) {
  const fetch = recordingFetch(({ path, uri }) =>
    path.endsWith('/ls')
      ? ok([{ uri: a }, { uri: b }])
      : path.endsWith('/stat')
        ? ok({ isDir: false })
        : ok('demo'),
  );
  const calls = [],
    ref = createRef();
  const render = (extra = {}, accountId = 'first') =>
    h(
      OpenVikingProvider,
      { baseUrl: 'https://test.invalid', fetch, accountId },
      h(FileBrowser, {
        rootUri: root,
        slots: { dashboard: null },
        onNavigate: ({ uri: uri }) => calls.push(uri),
        ref,
        ...props,
        ...extra,
      }),
    );
  const v = await mount(render());
  for (
    let i = 0;
    i < 80 && !v.container.querySelector('[data-file-tree-row-id]');
    i++
  )
    await settle();
  if (!v.container.querySelector('[data-file-tree-row-id]'))
    throw Error('rows missing ' + v.container.textContent.slice(0, 110));
  return { v, fetch, ref, calls, render };
}
for (const mode of [
  'reverse',
  'account',
  'unmount',
  'cancel',
  'reverse-reveal',
])
  test(mode, async () => {
    const gate = deferred();
    let turn = 0;
    const { v, ref, calls, render } = await setup({
      confirmResourceLeave: () => (++turn === 1 ? gate.promise : true),
    });
    const open = ref.current.openResource;
    let one, two;
    try {
      await act(async () => {
        one = open(a, { reveal: mode === 'reverse-reveal' });
      });
      if (mode === 'account') await v.render(render({}, 'second'));
      else if (mode === 'unmount') await v.unmount();
      else
        await act(async () => {
          two = open(b, { reveal: mode === 'reverse-reveal' });
        });
      await settle();
      await act(async () => gate.resolve(mode !== 'cancel'));
      await settle();
      assert.equal(await one, false);
      assert.deepEqual(calls, two ? [b] : []);
      if (two) {
        assert.equal(await two, true);
        assert.equal(pick(v), b);
      }
    } finally {
      if (mode !== 'unmount') await v.unmount();
    }
  });
for (const [allow, hitUri, selected] of [
  [false, a, a],
  [true, a, a],
  [true, root + '/notes/.abstract.md', root + '/notes'],
])
  test(
    allow
      ? 'search waits for a controlled host to accept ' + hitUri
      : 'search keeps results after declining navigation',
    async () => {
      const fetch = recordingFetch((call) =>
        call.path === '/api/v1/search/find'
          ? ok({ resources: [{ uri: hitUri, score: 0.9 }] })
          : ok([]),
      );
      const changes = [];
      let guards = 0;
      const render = (uri) =>
        h(
          OpenVikingProvider,
          { baseUrl: 'https://test.invalid', fetch },
          h(FileBrowser, {
            uri,
            confirmResourceLeave() {
              guards++;
              return allow;
            },
            onNavigate: ({ uri: x }) => changes.push(x),
          }),
        );
      const v = await mount(render(null));
      const modal = () => document.querySelector('.ov-file-browser-search');
      const trigger = () =>
        v.container.querySelector('.ov-file-browser__search-trigger');
      const wait = (ms) => act(() => new Promise((r) => setTimeout(r, ms)));
      try {
        await act(async () => trigger().click());
        const field = modal().querySelector('input');
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            'value',
          ).set.call(field, 'alpha');
          field.dispatchEvent(new window.Event('input', { bubbles: true }));
        });
        await wait(460);
        const hit = modal().querySelector('[role=option]');
        if (!hit) throw Error('no hit');
        await act(async () => hit.click());
        await wait(380);
        assert.equal(guards, 1);
        assert.deepEqual(changes, allow ? [selected] : []);
        assert.ok(modal()?.querySelector('[role=option]'));
        assert.equal(modal()?.querySelector('input')?.value, 'alpha');
        if (allow) {
          await v.render(render(selected));
          await wait(400);
          // Arco may retain the hidden input across its exit transition.
          await act(async () => trigger().click());
          await wait(60);
          assert.ok(modal()?.querySelector('input') !== field);
          assert.equal(modal()?.querySelector('input')?.value, '');
          return;
        }
        await act(async () => trigger().click());
        await wait(60);
        assert.equal(modal()?.querySelector('input')?.value, 'alpha');
      } finally {
        await v.unmount();
      }
    },
  );
test('a newer command in the confirmation microtask wins', async () => {
  const gate = deferred();
  const { ref, v, calls } = await setup({
    confirmResourceLeave: () => (callsGuard++ === 0 ? gate.promise : true),
  });
  let callsGuard = 0;
  try {
    let one, two;
    await act(async () => {
      one = ref.current.openResource(a, { reveal: false });
      gate.resolve(true);
      queueMicrotask(() => {
        two = ref.current.openResource(b, { reveal: false });
      });
    });
    assert.equal(await one, false);
    assert.equal(await two, true);
    assert.deepEqual(calls, [b]);
  } finally {
    await v.unmount();
  }
});
test('omitting a controlled URI cannot restore a stale resource', async () => {
  const { v, render, calls } = await setup({ uri: a });
  try {
    await v.render(render({ uri: b }));
    await settle();
    await v.render(render({ uri: undefined }));
    await settle();
    assert.equal(pick(v), b);
    assert.deepEqual(calls, []);
  } finally {
    await v.unmount();
  }
});
