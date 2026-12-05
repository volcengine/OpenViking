import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h } from 'react';

import { join } from 'node:path';

import { pathToFileURL } from 'node:url';

import { OvClientError } from '@openviking/react/client';

import { FilePreview } from '@openviking/react/components/file-preview';

import { mount } from './helpers/module-dom.mjs';

import { notificationError } from './helpers/feedback-dom.mjs';

const button = (name) =>
  [...document.querySelectorAll('button')].find(
    (node) =>
      node.textContent === name || node.getAttribute('aria-label') === name,
  );

const click = (node) =>
  act(async () => {
    assert.ok(node);
    node.click();
  });

const clipboard = (writeText) =>
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

const tree = (error, locale = 'en-US') =>
  h(FilePreview, {
    locale,
    labels: { actionFailed: 'Operation failed' },
    tabs: [
      {
        kind: 'file',
        key: 'file',
        source: { fileName: 'error.md', content: 'Normal content' },
        actions: [
          {
            key: 'export',
            label: 'Export',
            icon: h('svg'),
            onClick: async () => {
              throw error;
            },
          },
        ],
      },
    ],
  });

export {
  OvClientError,
  act,
  assert,
  button,
  click,
  clipboard,
  h,
  join,
  mount,
  notificationError,
  pathToFileURL,
  test,
  tree,
};
