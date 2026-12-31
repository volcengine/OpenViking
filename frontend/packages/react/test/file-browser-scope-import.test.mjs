import { initI18n } from '@openviking/react/i18n';
import {
  fixture,
  target,
  tree,
  workflow,
  openAction,
} from './helpers/preview-native-dom.mjs';
import { act, createElement as h } from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { mount, recordingFetch, ok, settle } from './helpers/module-dom.mjs';

const rootUri = 'viking://resources';
const folder = rootUri + '/alpha';
const listing = () =>
  recordingFetch(({ path, uri }) =>
    path.endsWith('/fs/ls')
      ? ok(uri === rootUri ? [{ uri: folder, isDir: true }] : [])
      : ok({ isDir: true }),
  );

test('default and wrapped import actions track changes to readOnly', async () => {
  const fetch = listing();
  let called = 0;
  const wrap = ({ trigger, disabled }) =>
    h('div', { 'aria-disabled': disabled }, trigger);
  const render = (readOnly, entry) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(FileBrowser, {
        rootUri,
        readOnly,
        onImportResources: () => called++,
        slots: { importResources: entry },
      }),
    );
  const v = await mount(render(false));
  const action = () =>
    v.container.querySelector('button.ov-file-browser-action-bar__action');
  try {
    for (const entry of [undefined, wrap]) {
      for (const blocked of [false, true, false]) {
        await v.render(render(blocked, entry));
        const n = called;
        assert.equal(action().disabled, blocked);
        if (entry)
          assert.equal(
            action().parentElement.getAttribute('aria-disabled'),
            String(blocked),
          );
        await act(async () => action().click());
        assert.equal(called, n + Number(!blocked));
      }
    }
    await v.render(render(false, null));
    assert.equal(action(), null);
  } finally {
    await v.unmount();
  }
});

for (const mode of ['list', 'snapshot', 'path']) {
  test('scope changes discard the initial expansion ' + mode, async () => {
    const fetch = listing();
    const defaults =
      mode === 'list'
        ? {
            defaultExpansion: {
              expandedUris: [folder],
              collapsedUris: [],
            },
          }
        : mode === 'path'
          ? { defaultExpansion: folder }
          : {
              defaultExpansion: {
                expandedUris: [folder],
                collapsedUris: [],
              },
            };
    const render = (accountId) =>
      h(
        OpenVikingProvider,
        { fetch, accountId },
        h(FileBrowser, { rootUri, ...defaults }),
      );
    const v = await mount(render('A'));
    const requests = () =>
      fetch.calls
        .filter((c) => c.path.endsWith('/ls'))
        .map((c) => [
          new Headers(c.init.headers).get('x-openviking-account'),
          c.uri,
        ]);
    try {
      await settle();
      assert.ok(requests().some(([id, uri]) => id === 'A' && uri === folder));
      await v.render(render('B'));
      await settle();
      assert.ok(requests().some(([id, uri]) => id === 'B' && uri === rootUri));
      assert.ok(!requests().some(([id, uri]) => id === 'B' && uri === folder));
      assert.equal(
        v.container
          .querySelector('[data-file-tree-row-id="' + folder + '"]')
          .getAttribute('aria-expanded'),
        'false',
      );
    } finally {
      await v.unmount();
    }
  });
}

test('configuration names with spaces still reference one active tab', async () => {
  const label = 'Config action';
  await initI18n('en', { file_browser_preview_workflow_configure: label });
  const configs = ['Report 1', 'Report_1'].map((compile_name) => ({
    compile_name,
    to: target,
    from: ['viking://resources/source'],
    skill: 'viking://system/compile/example-skills/llm-wiki',
  }));
  const fetch = fixture(target, true, ({ path, query }) => {
    if (path.endsWith('/fs/attrs'))
      return ok({ attrs: { tags: ['compile_target=true'] } });
    if (path.endsWith('/compile/configs')) return ok({ configs });
    if (path.endsWith('/compile/config'))
      return ok(
        configs.find((item) => item.compile_name === query.compile_name),
      );
  });
  const v = await mount(tree(fetch, target));
  try {
    await openAction(label);
    const panel = workflow().querySelector(
      '[role="tabpanel"][aria-labelledby]',
    );
    const id = panel.getAttribute('aria-labelledby');
    assert.doesNotMatch(id, /\s/);
    assert.equal(
      document.getElementById(id),
      workflow().querySelector('[role="tab"][aria-selected="true"]'),
    );
  } finally {
    await v.unmount();
  }
});
