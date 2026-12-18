import assert from 'node:assert/strict';

import { setTimeout as delay } from 'node:timers/promises';

import { beforeEach, test } from 'node:test';

import { act, createElement, StrictMode } from 'react';

import { mount, ok, settle } from './helpers/module-dom.mjs';

import { mockAgentConnectCatalog } from './helpers/agent-connect-catalog.mjs';

import { FileBrowserActionBar } from '@openviking/react/components/file-browser-action-bar';

import { FileBrowser } from '@openviking/react/modules/file-browser';

import { OpenVikingProvider } from '@openviking/react/client';

for (const name of ['MutationObserver', 'HTMLIFrameElement', 'SVGElement'])
  globalThis[name] = window[name];

globalThis.getComputedStyle = window.getComputedStyle.bind(window);

beforeEach((t) => {
  mockAgentConnectCatalog(t);
});

const drawer = () =>
  document.querySelector('[role="dialog"][aria-modal="true"]');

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
  createElement(FileBrowserActionBar, {
    locale: 'en-US',
    agentConnect: { apiKey: 'drawer-demo-key', ...props },
  });

const moduleEntry = () =>
  createElement(
    OpenVikingProvider,
    { fetch: () => ok([]) },
    createElement(FileBrowser, {
      locale: 'en-US',
      agentConnect: { apiKey: 'drawer-demo-key' },
    }),
  );

export {
  StrictMode,
  act,
  assert,
  assertScrollLocked,
  click,
  createElement,
  drawer,
  entry,
  finishTransition,
  moduleEntry,
  mount,
  settle,
  test,
};
