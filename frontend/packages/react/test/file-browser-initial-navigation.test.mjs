import { QueryClient } from '@tanstack/react-query';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRef, createElement as h, act } from 'react';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';
import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';
import { command, ROOT, DIR } from './helpers/file-browser-reveal.mjs';

for (const uri of [ROOT, DIR]) {
  test(
    'initial reveal reuses the first listing, explicit navigation refreshes ' +
      uri,
    async () => {
      const fetch = recordingFetch((call) => {
        if (call.path.endsWith('/ls'))
          return ok(call.uri === ROOT ? [{ uri: DIR, isDir: true }] : []);
        if (call.path.endsWith('/stat')) return ok({ isDir: true });
        return ok('summary');
      });
      const ref = createRef();
      const count = () =>
        fetch.calls.filter((x) => x.uri === uri && x.path.endsWith('/ls'))
          .length;
      const view = await mount(
        h(
          OpenVikingProvider,
          { baseUrl: 'https://ov.test', fetch },
          h(FileBrowser, {
            ref,
            uri,
            rootUri: ROOT,
            slots: { dashboard: null },
            defaultExpansion: uri === DIR ? DIR : undefined,
            onNavigate: () =>
              assert.fail('initial reveal must not write the route'),
          }),
        ),
      );
      try {
        await settle();
        assert.equal(count(), 1);
        await command(ref, uri, { view: 'dashboard' });
        await settle();
        assert.equal(count(), 2);
      } finally {
        await view.unmount();
      }
    },
  );
}

test('only the latest row click notifies the controlled host, and a repeat keeps its view', async () => {
  const fetch = recordingFetch((call) =>
    call.path.endsWith('/ls') ? ok([{ uri: DIR, isDir: true }]) : ok('summary'),
  );
  const events = [];
  const view = await mount(
    h(
      OpenVikingProvider,
      { baseUrl: 'https://ov.test', fetch },
      h(FileBrowser, {
        uri: DIR,
        rootUri: ROOT,
        slots: { dashboard: null },
        onNavigate: (event) => events.push(event),
      }),
    ),
  );
  try {
    await settle();
    const row = view.container.querySelector(
      '[data-file-tree-row-id="' + DIR + '"]',
    );
    assert.equal(row.getAttribute('data-entry-type'), 'directory');
    await act(async () => row.click());
    assert.deepEqual(events, [
      {
        kind: 'reselect',
        uri: DIR,
        entry: { name: 'nested', type: 'directory' },
      },
    ]);
  } finally {
    await view.unmount();
  }
});

test('a remounted deep link retries one cached miss when another client just created a file', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60000 } },
  });
  const file = ROOT + '/new-file';
  let created = false;
  const fetch = recordingFetch(({ path }) => {
    if (path.endsWith('/ls'))
      return ok(created ? [{ uri: file, isDir: false }] : []);
    return path.endsWith('/stat') ? ok({ isDir: false }) : ok('sample');
  });
  const show = (key, uri) =>
    h(
      OpenVikingProvider,
      { queryClient, fetch, baseUrl: 'https://ov.test' },
      h(FileBrowser, {
        key,
        rootUri: ROOT,
        uri,
        slots: { dashboard: null },
        onNavigate: () => assert.fail('must not echo'),
      }),
    );
  const view = await mount(show('before', null));
  try {
    await settle();
    assert.equal(fetch.countOf('/api/v1/fs/ls'), 1);
    created = true;
    await view.render(show('after', file));
    await settle();
    const selected = view.container.querySelector(
      '[role=treeitem][aria-selected=true]',
    );
    assert.equal(selected?.getAttribute('data-file-tree-row-id'), file);
    assert.equal(fetch.countOf('/api/v1/fs/ls'), 2);
  } finally {
    await view.unmount();
    queryClient.clear();
  }
});
