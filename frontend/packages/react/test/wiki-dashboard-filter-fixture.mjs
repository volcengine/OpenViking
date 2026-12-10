import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h } from 'react';

import { mount } from './helpers/module-dom.mjs';

import { WikiDashboard } from '@openviking/react/components/wiki-dashboard';

const key = (node, value) =>
  act(async () =>
    node.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: value,
        keyCode: { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 }[value],
        bubbles: true,
        cancelable: true,
      }),
    ),
  );

export { WikiDashboard, act, assert, h, key, mount, test };
