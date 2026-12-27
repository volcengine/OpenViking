import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';
import {
  deferred,
  mount,
  ok,
  recordingFetch,
  settle,
} from './helpers/module-dom.mjs';

import { ROOT, DIR, listing } from './helpers/file-browser-reveal.mjs';

test('tree entry selection reports its type immediately and supports reselecting', async () => {
  const pending = deferred();
  const file = `${ROOT}/first.png`;
  const selected = [],
    navigated = [];
  const fetch = recordingFetch((call) => {
    if (call.path === '/api/v1/fs/ls' && call.uri === ROOT)
      return ok([{ uri: DIR, isDir: true }, { uri: file }]);
    if (call.path === '/api/v1/fs/ls' && call.uri === DIR)
      return pending.promise;
    return listing(call);
  });
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, baseUrl: 'https://ov.test' },
      h(FileBrowser, {
        rootUri: ROOT,
        slots: { dashboard: null },
        onNavigate: (intent) => {
          if (intent.kind !== 'reselect') navigated.push(intent.uri);
          if (intent.kind !== 'resource')
            selected.push([intent.uri, intent.entry.type]);
        },
      }),
    ),
  );
  const row = (uri) =>
    view.container.querySelector(`[data-file-tree-row-id="${uri}"]`);
  try {
    await act(() => row(DIR).click());
    assert.deepEqual(selected, [[DIR, 'directory']]);
    await act(() => row(DIR).click());
    assert.deepEqual(selected, [
      [DIR, 'directory'],
      [DIR, 'directory'],
    ]);
    assert.equal(
      fetch.calls.filter(
        ({ path, uri }) => path === '/api/v1/fs/ls' && uri === DIR,
      ).length,
      1,
    );
    await act(() =>
      row(file).dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    assert.deepEqual(selected, [
      [DIR, 'directory'],
      [DIR, 'directory'],
      [file, 'file'],
    ]);
    await act(() => row(file).click());
    assert.deepEqual(navigated, [DIR, file]);
    assert.deepEqual(selected.pop(), [file, 'file']);
    await act(async () => pending.resolve(await ok([])));
    await settle();
    await act(() => row(DIR).click());
    assert.deepEqual(selected, [
      [DIR, 'directory'],
      [DIR, 'directory'],
      [file, 'file'],
      [DIR, 'directory'],
    ]);
  } finally {
    await view.unmount();
  }
});
