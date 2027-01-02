import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import {
  deferred,
  mount,
  ok,
  recordingFetch,
  settle,
} from './helpers/module-dom.mjs';

const root = 'viking://resources',
  folder = root + '/media';
async function setup(t) {
  const pending = deferred(),
    nav = [],
    calls = [];
  let allow = false;
  const fetch = recordingFetch(({ path, uri }) => {
    if (path.endsWith('/fs/ls')) {
      if (uri === root) return ok([{ uri: folder, isDir: true }]);
      if (uri !== folder) return ok([]);
      return ok([
        { uri: folder + '/through', isDir: true, access: 'container' },
        { uri: folder + '/child', isDir: true },
        { uri: folder + '/note.md', isDir: false },
      ]);
    }
    if (path.endsWith('/fs/stat'))
      return ok({ uri, isDir: uri !== folder + '/note.md' });
    if (path.endsWith('/abstract') || path.endsWith('/overview'))
      return pending.promise.then(() => ok('summary'));
    return ok('body');
  });
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, baseUrl: 'https://ov.test' },
      h(FileBrowser, {
        rootUri: root,
        uri: folder,
        acl: true,
        slots: { dashboard: null },
        editing: {
          confirmLeave: async () => {
            calls.push(true);
            return allow;
          },
        },
        onNavigate: (e) => nav.push(e),
      }),
    ),
  );
  t.after(async () => {
    await view.unmount();
    pending.resolve();
  });
  await settle();
  const find = (s) => view.container.querySelector(s);
  const click = async (node, double = false) => {
    assert.ok(node);
    await act(async () => {
      if (double)
        node.dispatchEvent(
          new window.MouseEvent('dblclick', { bubbles: true }),
        );
      else node.click();
    });
    await settle();
  };
  const entry = (name) => find('.ov-directory [title="' + name + '"]');
  const tab = (i) =>
    view.container.querySelectorAll('.ov-file-preview__levels [role="tab"]')[i];
  return {
    entry,
    tab,
    click,
    find,
    nav,
    calls,
    fetch,
    approve: () => {
      allow = true;
    },
  };
}
test('traversal-only directories cannot become preview targets', async (t) => {
  const { entry, click, nav, find } = await setup(t);
  for (let i = 0; i < 2; i++) {
    assert.equal(entry('through').disabled, true);
    await click(entry('through'));
    assert.equal(nav.length, 0);
    if (!i) await click(find('.ov-directory__bar [aria-pressed=false]'));
  }
});
test('pending summaries keep Contents reachable', async (t) => {
  const { tab, click, entry } = await setup(t);
  for (const index of [0, 1]) {
    await click(tab(index));
    assert.ok(tab(2));
    await click(tab(2));
    assert.ok(entry('note.md'));
  }
});
for (const mode of ['folder', 'double click', 'quick preview'])
  test('guarded directory navigation: ' + mode, async (t) => {
    const { calls, nav, approve, entry, click, find, fetch } = await setup(t);
    if (mode === 'quick preview') await click(entry('note.md'));
    const open = () =>
      mode === 'folder'
        ? click(entry('child'))
        : mode === 'double click'
          ? click(entry('note.md'), true)
          : click(find('.ov-directory__preview button'));
    const now = Date.now;
    t.mock.method(Date, 'now', () => now() + 10000);
    fetch.calls.length = 0;
    await open();
    assert.equal(calls.length, 1);
    assert.equal(nav.length, 0);
    approve();
    await open();
    assert.equal(nav.length, 1);
    assert.deepEqual(
      fetch.calls.filter((c) => c.path.endsWith('/fs/ls')).map((c) => c.uri),
      mode === 'folder' ? [folder + '/child'] : [],
    );
  });
