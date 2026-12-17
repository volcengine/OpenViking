import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { act, click } from './helpers/command-console-dom.mjs';
import './helpers/console-dom.mjs';

const { ReferenceTags } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'reference-tags.js'))
);
const { ResourceLink } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'resource-link.js'))
);
const labels = {
  reference: 'References',
  openReference: 'Open {uri}',
  removeReference: 'Remove reference',
};
const source = Object.freeze(
  Array.from({ length: 7 }, (_, i) =>
    Object.freeze({
      name: i === 0 ? 'project' : 'README.md',
      uri:
        i === 0
          ? 'viking://resources/project'
          : `viking://resources/project-${i}/README.md`,
      type: i === 0 ? 'directory' : 'file',
    }),
  ),
);

async function mount() {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let selected;
  let opened;
  function Host() {
    const [items, change] = useState(source);
    selected = items;
    return h(ReferenceTags, {
      config: { selected: items, onChange: change },
      labels,
      onOpenUri: (uri) => {
        opened = uri;
      },
    });
  }
  await act(() => root.render(h(Host)));
  return {
    container,
    get selected() {
      return selected;
    },
    get opened() {
      return opened;
    },
    async dispose() {
      await act(() => root.unmount());
      container.remove();
    },
  };
}

test('references show five full paths and keep identically named files independent', async () => {
  const host = await mount();
  try {
    const paths = [
      ...host.container.querySelectorAll('.ov-viking-bot__reference-path'),
    ];
    assert.deepEqual(
      paths.map((x) => x.textContent),
      source.slice(0, 5).map((x) => x.uri),
    );
    assert.deepEqual(
      paths.map((node) => node.closest('a')?.getAttribute('aria-label')),
      source.slice(0, 5).map((item) => `Open ${item.uri}`),
    );
    assert.equal(
      host.container.querySelector('.ov-viking-bot__reference-more')
        .textContent,
      '+2',
    );
    const link = host.container.querySelector(
      `a[aria-label="Open ${source[1].uri}"]`,
    );
    assert.equal(link.getAttribute('href'), source[1].uri);
    await click(link);
    assert.equal(host.opened, source[1].uri);
    await click(
      host.container.querySelector(
        `button[aria-label="Remove reference: ${source[1].uri}"]`,
      ),
    );
    assert.equal(host.selected.length, 6);
    assert.ok(host.selected.some((x) => x.uri === source[2].uri));
    assert.equal(source.length, 7);
  } finally {
    await host.dispose();
  }
});

test('resource links require an available destination and preserve the URI', async () => {
  const reference = 'viking://resources/目录 含空格';
  const opened = [];
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const open = (uri) => opened.push(uri);
  const render = (props = {}) =>
    act(() =>
      root.render(h(ResourceLink, { uri: reference, ...props }, 'Folder')),
    );
  const link = () => container.querySelector('a[href]');
  try {
    await render({ onOpenUri: open });
    assert.equal(link()?.getAttribute('href'), reference);
    await click(link());
    assert.deepEqual(opened, [reference]);

    await render({ uri: 'viking://', onOpenUri: open });
    assert.equal(link()?.getAttribute('href'), 'viking://');
    await click(link());
    assert.deepEqual(opened, [reference, 'viking://']);

    await render({ onOpenUri: open, disabled: true });
    assert.equal(link(), null);
    await render({ onOpenUri: open, uri: undefined });
    assert.equal(link(), null);
    await render();
    assert.equal(link(), null);
    assert.equal(container.textContent, 'Folder');
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});
