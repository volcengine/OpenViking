import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { mount, ok } from './helpers/module-dom.mjs';
import { mockAgentConnectCatalog } from './helpers/agent-connect-catalog.mjs';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';

const drawer = () =>
  document.querySelector('.ov-file-browser-action-bar__drawer .arco-drawer');
const click = (element) =>
  act(() => {
    element.focus();
    element.click();
  });
const finishTransition = () => act(() => delay(350));
const moduleEntry = (props) =>
  createElement(
    OpenVikingProvider,
    { fetch: () => ok([]) },
    createElement(FileBrowser, {
      agentConnect: { apiKey: 'demo-key' },
      ...props,
    }),
  );

test('the built-in drawer opens, closes and can reopen without external state', async (t) => {
  mockAgentConnectCatalog(t);
  const host = await mount(moduleEntry({}));
  const trigger = host.container.querySelector('[aria-haspopup="dialog"]');
  try {
    await click(trigger);
    assert.ok(drawer());
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    await click(drawer().querySelector('.arco-drawer-close-icon'));
    await finishTransition();
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    await click(trigger);
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    await click(
      document.querySelector(
        '.ov-file-browser-action-bar__drawer .arco-drawer-mask',
      ),
    );
    await finishTransition();
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  } finally {
    await host.unmount();
  }
});
