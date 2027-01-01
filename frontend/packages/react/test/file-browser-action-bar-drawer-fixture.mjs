import assert from 'node:assert/strict';

import { setTimeout as delay } from 'node:timers/promises';

import { beforeEach, test } from 'node:test';

import { act, createElement, StrictMode } from 'react';

import { mount, ok, settle } from './helpers/module-dom.mjs';

import { mockAgentConnectCatalog } from './helpers/agent-connect-catalog.mjs';

import { FileBrowser } from '@openviking/react/modules/file-browser';

import { OpenVikingProvider } from '@openviking/react/client';

for (const name of ['MutationObserver', 'HTMLIFrameElement', 'SVGElement'])
  globalThis[name] = window[name];

globalThis.getComputedStyle = window.getComputedStyle.bind(window);

beforeEach((t) => {
  mockAgentConnectCatalog(t);
});

const drawer = () =>
  document.querySelector('.ov-file-browser-action-bar__drawer .arco-drawer');
const closeButton = (panel = drawer()) =>
  panel?.querySelector('.arco-drawer-close-icon');
const mask = () =>
  document.querySelector(
    '.ov-file-browser-action-bar__drawer .arco-drawer-mask',
  );

const click = async (element) => {
  await act(() => {
    element.focus();
    element.click();
  });
};

const finishTransition = () => act(() => delay(350));

const assertScrollLocked = () => {
  assert.equal(document.body.style.overflowX, 'hidden');
  assert.equal(document.body.style.overflowY, 'hidden');
};

const entry = (props = {}) =>
  createElement(
    OpenVikingProvider,
    { fetch: () => ok([]) },
    createElement(FileBrowser, {
      locale: 'en-US',
      agentConnect: { apiKey: 'drawer-demo-key', ...props },
    }),
  );

export {
  StrictMode,
  act,
  assert,
  assertScrollLocked,
  click,
  closeButton,
  createElement,
  drawer,
  entry,
  finishTransition,
  mask,
  mount,
  settle,
  test,
};
