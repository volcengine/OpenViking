import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { getFileTypeIcon } from '@openviking/react/icons';
import { renderMarkup } from './helpers/csr-render.mjs';
import { mount } from './helpers/module-dom.mjs';

const svgPathSignature = (nodeOrHtml) => {
  const html =
    typeof nodeOrHtml === 'string' ? nodeOrHtml : nodeOrHtml.innerHTML;
  return [...html.matchAll(/\bd="([^"]+)"/g)].map((match) => match[1]);
};

const { ReferencePicker } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'reference-picker.js'))
);

test('the reference picker uses row-end layout and matches file-type icons to extensions', async () => {
  const view = await mount(
    createElement(ReferencePicker, {
      config: {
        rows: [
          {
            kind: 'entry',
            id: 'deep-md',
            uri: 'viking://resources/a/b/c/d/e/f/deep-file.md',
            name: '测试页面3-10-完整深层级文件名.md',
            type: 'file',
            depth: 8,
          },
          {
            kind: 'entry',
            id: 'deep-png',
            uri: 'viking://resources/a/b/c/d/e/f/photo.png',
            name: 'photo.png',
            type: 'file',
            depth: 8,
          },
          {
            kind: 'entry',
            id: 'deep-heic',
            uri: 'viking://resources/a/b/c/d/e/f/photo.heic',
            name: 'photo.heic',
            type: 'file',
            depth: 8,
          },
          {
            kind: 'entry',
            id: 'deep-pdf',
            uri: 'viking://resources/a/b/c/d/e/f/report.pdf',
            name: 'report.pdf',
            type: 'file',
            depth: 8,
          },
        ],
        selected: [],
        onChange() {},
      },
      locale: 'zh-CN',
      onSelect() {},
    }),
  );
  try {
    const rows = [...view.container.querySelectorAll('[role="treeitem"]')];
    assert.equal(rows.length, 4);
    assert.equal(rows[0].getAttribute('data-trailing-position'), 'row-end');
    const defaultPaths = svgPathSignature(
      renderMarkup(createElement(getFileTypeIcon('unknown.bin'))),
    );
    const expected = [
      {
        name: '测试页面3-10-完整深层级文件名.md',
        light: '#199f43',
        dark: '#5ecc71',
      },
      { name: 'photo.png', light: '#d32a61', dark: '#ff678d' },
      { name: 'photo.heic', light: '#d32a61', dark: '#ff678d' },
      { name: 'report.pdf', light: '', dark: '' },
    ];
    for (const [index, spec] of expected.entries()) {
      const icon = rows[index].querySelector('svg.ov-ui-file-type-icon');
      assert.ok(icon, `${spec.name} must render shared file-type icon`);
      assert.equal(rows[index].querySelector('.ov-file-tree__file-icon'), null);
      const renderedPaths = svgPathSignature(icon);
      const expectedPaths = svgPathSignature(
        renderMarkup(createElement(getFileTypeIcon(spec.name))),
      );
      assert.ok(renderedPaths.length > 0);
      assert.deepEqual(
        renderedPaths,
        expectedPaths,
        `${spec.name} must match its resolved file-type SVG glyph`,
      );
      assert.notDeepEqual(
        renderedPaths,
        defaultPaths,
        `${spec.name} must not fall back to the default file glyph`,
      );
      assert.equal(
        icon.style.getPropertyValue('--ov-ui-file-type-icon-light'),
        spec.light,
      );
      assert.equal(
        icon.style.getPropertyValue('--ov-ui-file-type-icon-dark'),
        spec.dark,
      );
    }
  } finally {
    await view.unmount();
  }
});
