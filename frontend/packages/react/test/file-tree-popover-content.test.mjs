import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';

import { initI18n } from '@openviking/react/i18n';
import { FileTree } from '@openviking/react/components/file-tree';

globalThis.MutationObserver = window.MutationObserver;

test('row titles use entry names and trailing hover suppresses only the row card', async () => {
  const tree = await mount(
    createElement(FileTree, {
      rows: ['directory', 'file'].map((type) => ({
        kind: 'entry',
        id: type,
        type,
        depth: 0,
        uri: `viking://resources/${type}`,
        name: `${type} name`,
      })),
      renderRowTooltip: (row) => `Information: ${row.name}`,
      renderRowTrailing: () => createElement('button', null, 'Dashboard'),
    }),
  );
  const hover = async (from, to) => {
    await act(async () => {
      from?.dispatchEvent(
        new window.MouseEvent('mouseout', {
          bubbles: true,
          relatedTarget: to,
        }),
      );
      to?.dispatchEvent(
        new window.MouseEvent('mouseover', {
          bubbles: true,
          relatedTarget: from,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 330));
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 240)));
  };
  try {
    const rows = tree.container.querySelectorAll('[role="treeitem"]');
    for (const [index, type] of ['directory', 'file'].entries()) {
      assert.match(rows[index].textContent, new RegExp(`${type} name`));
      assert.equal(rows[index].title, '');
    }
    const row = rows[0];
    const label = row.querySelector('.ov-file-tree__label');
    const button = row.querySelector('.ov-file-tree__trailing button');
    assert.equal(button.closest('[title]')?.title, '');
    await hover(null, button);
    assert.ok(document.querySelector('.arco-popover-content') === null);
    await hover(button, label);
    assert.equal(
      document.querySelector('.arco-popover-content')?.textContent,
      'Information: directory name',
    );
    await hover(label, button);
    assert.ok(document.querySelector('.arco-popover-content') === null);
    await hover(button, document.body);
    assert.ok(document.querySelector('.arco-popover-content') === null);
    await hover(document.body, label);
    assert.ok(document.querySelector('.arco-popover-content'));
  } finally {
    await tree.unmount();
  }
});

test('a directory popover shows a description label only when supplied', async () => {
  const rows = [
    {
      kind: 'entry',
      id: 'resources',
      uri: 'viking://resources',
      name: 'resources',
      type: 'directory',
      depth: 0,
    },
  ];
  await initI18n('zh');
  const tree = await mount(createElement(FileTree, { rows, locale: 'zh-CN' }));
  const description = () =>
    document.querySelector(
      '.ov-file-tree__info-popover .ov-file-tree__info-description',
    )?.textContent;
  try {
    const row = tree.container.querySelector('[role="treeitem"]');
    await act(async () => {
      row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 330));
    });
    assert.equal(description(), '团队成员共享的知识资料');

    await tree.render(
      createElement(FileTree, {
        rows,
        locale: 'zh-CN',
        labels: { info: { field: { description: '目录用途' } } },
      }),
    );
    assert.equal(description(), '目录用途 团队成员共享的知识资料');

    await act(() => initI18n('en'));
    await tree.render(createElement(FileTree, { rows, locale: 'en-US' }));
    assert.equal(description(), 'Knowledge shared by team members');
  } finally {
    await tree.unmount();
  }
});
