import { initI18n } from '@openviking/react/i18n';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';

import { mount } from './helpers/module-dom.mjs';
import { FileTree } from '@openviking/react/components/file-tree';
import { sizePopup } from './helpers/popup-dom.mjs';

globalThis.MutationObserver = window.MutationObserver;

test('only rows without a popover use native titles', async () => {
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
      renderRowTooltip: (row) =>
        row.type === 'directory' ? `Information: ${row.name}` : null,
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
  };
  try {
    const rows = tree.container.querySelectorAll('[role="treeitem"]');
    assert.equal(rows[0].hasAttribute('title'), false);
    assert.equal(rows[1].title, 'file name');
    const row = rows[0];
    const label = row.querySelector('.ov-file-tree__label');
    const button = row.querySelector('.ov-file-tree__trailing button');
    assert.equal(button.closest('[title]').title, '');
    await hover(null, button);
    assert.equal(row.classList.contains('arco-popover-open'), false);
    await hover(button, label);
    assert.equal(
      document.querySelector('.arco-popover')?.textContent,
      'Information: directory name',
    );
    await hover(label, button);
    assert.equal(row.classList.contains('arco-popover-open'), false);
    await hover(button, document.body);
    assert.equal(
      row.classList.contains('arco-popover-open'),
      false,
      'leaving the row directly from its trailing action must keep the popover closed',
    );
    await hover(null, label);
    assert.equal(
      document.querySelector('.arco-popover')?.textContent,
      'Information: directory name',
    );
  } finally {
    await tree.unmount();
  }
});

test('a wide tree row anchors its popover to the visible scrollport', async () => {
  const tree = await mount(
    createElement(
      'div',
      { style: { overflowX: 'auto' } },
      createElement(FileTree, {
        rows: [
          {
            kind: 'entry',
            id: 'memories',
            uri: 'viking://user/default/memories',
            name: 'memories',
            type: 'directory',
            depth: 2,
          },
        ],
      }),
    ),
  );
  try {
    const scrollport = tree.container.firstElementChild;
    scrollport.getBoundingClientRect = () =>
      new window.DOMRect(28, 20, 336, 300);
    Object.defineProperties(scrollport, {
      clientWidth: { value: 336 },
      clientHeight: { value: 300 },
    });
    const row = scrollport.querySelector('[role="treeitem"]');
    let scrollLeft = 0;
    row.getBoundingClientRect = () =>
      new window.DOMRect(28 - scrollLeft, 60, 625, 32);
    const anchor = row.querySelector('.ov-file-tree__popover-anchor');
    anchor.getBoundingClientRect = () => new window.DOMRect(364, 60, 0, 32);
    anchor.getClientRects = () => [anchor.getBoundingClientRect()];

    await act(async () => {
      row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 330));
    });
    const surface = document.querySelector('.arco-popover');
    assert.ok(surface, 'hovering a directory must open its information card');
    sizePopup(surface);
    await act(async () => {
      window.dispatchEvent(new window.Event('resize'));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    assert.equal(surface.style.left, '376px');
    assert.equal(surface.getAttribute('trigger-placement'), 'right');

    scrollLeft = 120;
    await act(async () => {
      scrollport.dispatchEvent(new window.Event('scroll'));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(
      surface.style.left,
      '376px',
      'horizontal scrolling must keep the card beside the visible row edge',
    );
  } finally {
    await tree.unmount();
  }
});

test('a directory popover shows an arrow and only shows a description label when supplied', async () => {
  await initI18n('zh');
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
    assert.ok(
      document.querySelector('.ov-file-tree__info-popover .arco-popover-arrow'),
    );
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
