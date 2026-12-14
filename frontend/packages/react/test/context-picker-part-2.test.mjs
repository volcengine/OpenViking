import { mount } from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { ContextPicker } from '@openviking/react/components/context-picker';
import { DocumentIcon, getFileTypeIcon } from '@openviking/react/icons';
import { renderMarkup } from './helpers/csr-render.mjs';

const svgPathSignature = (nodeOrHtml) => {
  const html =
    typeof nodeOrHtml === 'string' ? nodeOrHtml : nodeOrHtml.innerHTML;
  return [...html.matchAll(/\bd="([^"]+)"/g)].map((match) => match[1]);
};

const dialog = () => document.querySelector('.ov-context-picker[role=dialog]');

test('selected file summary renders matched file-type icon instead of generic DocumentIcon', async () => {
  const skill = {
    kind: 'entry',
    type: 'file',
    name: 'SKILL.md',
    uri: 'viking://system/compile/example-skills/demo/SKILL.md',
    id: 'skill-md',
    depth: 0,
  };
  const view = await mount(
    h(ContextPicker, {
      open: true,
      autoRevealDisabled: true,
      rows: [skill],
      value: [skill],
      showSelection: true,
      onCancel() {},
    }),
  );
  try {
    const selectedIcon = dialog().querySelector(
      '.ov-context-picker__selected-entry > svg.ov-ui-file-type-icon',
    );
    assert.ok(
      selectedIcon,
      'selected summary must render shared file-type icon',
    );
    const renderedPaths = svgPathSignature(selectedIcon);
    assert.deepEqual(
      renderedPaths,
      svgPathSignature(renderMarkup(h(getFileTypeIcon('SKILL.md')))),
    );
    assert.notDeepEqual(
      renderedPaths,
      svgPathSignature(renderMarkup(h(DocumentIcon))),
    );
    assert.equal(
      selectedIcon.style.getPropertyValue('--ov-ui-file-type-icon-light'),
      '#199f43',
    );
    assert.equal(
      selectedIcon.style.getPropertyValue('--ov-ui-file-type-icon-dark'),
      '#5ecc71',
    );
  } finally {
    await view.unmount();
  }
});
