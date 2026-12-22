import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount, settle } from './helpers/module-dom.mjs';
import { FILE_TREE_ROW_ATTRIBUTE } from '@openviking/react/components/file-tree';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';

globalThis.MutationObserver = window.MutationObserver;

test('FileBrowser keeps row icon DOM nodes mounted across file selection switches', async () => {
  const entries = [
    { uri: 'viking://resources/a.md', isDir: false },
    { uri: 'viking://resources/b.md', isDir: false },
  ];
  const json = (result) =>
    Promise.resolve(
      new Response(JSON.stringify({ status: 'ok', result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  const host = await mount(
    h(
      OpenVikingProvider,
      {
        baseUrl: 'https://ov.test',
        fetch: (input) =>
          String(input).includes('/fs/ls')
            ? json(entries)
            : String(input).includes('/content/read')
              ? json('# doc')
              : json({}),
      },
      h(FileBrowser, {
        rootUri: 'viking://resources',
        slots: { dashboard: null },
      }),
    ),
  );
  try {
    const rowA = host.container.querySelector(
      `[${FILE_TREE_ROW_ATTRIBUTE}="viking://resources/a.md"]`,
    );
    const rowB = host.container.querySelector(
      `[${FILE_TREE_ROW_ATTRIBUTE}="viking://resources/b.md"]`,
    );
    const iconA = rowA.querySelector(
      '.ov-file-tree__icon-slot',
    )?.firstElementChild;
    const iconB = rowB.querySelector(
      '.ov-file-tree__icon-slot',
    )?.firstElementChild;
    assert.ok(iconA && iconB);
    await act(() => rowB.click());
    await settle();
    assert.equal(
      rowA.querySelector('.ov-file-tree__icon-slot')?.firstElementChild,
      iconA,
    );
    assert.equal(
      rowB.querySelector('.ov-file-tree__icon-slot')?.firstElementChild,
      iconB,
    );
  } finally {
    await host.unmount();
  }
});
