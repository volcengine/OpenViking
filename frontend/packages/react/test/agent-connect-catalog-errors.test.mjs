import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { initI18n } from '@openviking/react/i18n';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import { agentConnectCatalog } from './helpers/agent-connect-catalog.mjs';
import { mount, settle } from './helpers/module-dom.mjs';

test('HTTP and invalid catalogs show retry and a failed refresh retains the last remote catalog', async (t) => {
  let now = 1_000;
  let mode = 'http';
  const requests = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.body, undefined);
    requests.push(new URL(url).pathname);
    if (mode === 'http') return new Response(null, { status: 503 });
    if (mode === 'invalid') return Response.json({ version: 1 });
    if (mode === 'remote') {
      const catalog = agentConnectCatalog('zh');
      catalog.mainstream.find(({ id }) => id === 'codex').name =
        'Codex Updated';
      return Response.json(catalog);
    }
    throw new TypeError('Failed to fetch');
  });
  await initI18n('zh');
  const view = createElement(AgentConnect, {
    apiKey: 'test-catalog-key',
  });
  let host = await mount(view);
  const retry = () => host.container.querySelector('button');
  const checkFailure = () => {
    assert.match(
      host.container.querySelector('[role="alert"]').textContent,
      /加载失败/,
    );
    assert.equal(host.container.querySelectorAll('[role="tab"]').length, 0);
    assert.ok(retry());
  };
  const checkReady = () => {
    assert.equal(host.container.querySelector('[role="alert"]'), null);
    assert.equal(
      host.container.querySelector('[aria-pressed="true"]').textContent,
      'Codex Updated',
    );
  };

  try {
    checkFailure();
    mode = 'invalid';
    await act(async () => retry().click());
    await settle();
    checkFailure();
    mode = 'remote';
    await act(async () => retry().click());
    await settle();
    checkReady();

    await host.unmount();
    now += 5 * 60_000 + 1;
    mode = 'network';
    host = await mount(view);
    checkReady();
    assert.deepEqual(
      requests,
      Array(4).fill('/agents/zh/agent-connect.v1.json'),
    );
  } finally {
    await host.unmount();
  }
});
