import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { getFileTypeIcon } from '@openviking/react/icons';
import { renderMarkup } from './helpers/csr-render.mjs';
import { mount } from './helpers/module-dom.mjs';

const svgPathSignature = (nodeOrHtml) => {
  const html =
    typeof nodeOrHtml === 'string' ? nodeOrHtml : nodeOrHtml.innerHTML;
  return [...html.matchAll(/\bd="([^"]+)"/g)].map((match) => match[1]);
};

const { ComposerAttachments, resolveVikingBotLabels } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-composer-tools.js'))
);

test('attachments render matched file-type glyphs, light/dark tokens, and error state rows', async () => {
  const labels = resolveVikingBotLabels('zh-CN');
  const view = await mount(
    h(ComposerAttachments, {
      items: [
        { key: 'img', name: 'photo.png' },
        { key: 'md', name: 'notes.md' },
        { key: 'docx-err', name: 'spec.docx', status: 'error' },
        { key: 'pdf-err', name: 'report.pdf', status: 'error' },
      ],
      labels,
      onRemove() {},
    }),
  );
  try {
    const rows = [
      ...view.container.querySelectorAll('li.ov-viking-bot__attachment-row'),
    ];
    assert.equal(rows.length, 4);
    const defaultPaths = svgPathSignature(
      renderMarkup(h(getFileTypeIcon('unknown.bin'))),
    );
    const expected = [
      { name: 'photo.png', light: '#d32a61', dark: '#ff678d', failed: false },
      { name: 'notes.md', light: '#199f43', dark: '#5ecc71', failed: false },
      { name: 'spec.docx', light: '', dark: '', failed: true },
      { name: 'report.pdf', light: '', dark: '', failed: true },
    ];
    for (const [index, spec] of expected.entries()) {
      const icon = rows[index].querySelector(
        'svg.ov-ui-file-type-icon.ov-viking-bot__attachment-icon',
      );
      assert.ok(icon, `${spec.name} must render shared file-type icon`);
      assert.equal(
        rows[index].classList.contains('ov-viking-bot__attachment-row--error'),
        spec.failed,
      );
      const renderedPaths = svgPathSignature(icon);
      assert.deepEqual(
        renderedPaths,
        svgPathSignature(renderMarkup(h(getFileTypeIcon(spec.name)))),
      );
      assert.notDeepEqual(renderedPaths, defaultPaths);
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
