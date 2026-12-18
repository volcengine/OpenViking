import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import { initI18n } from '@openviking/react/i18n';
import { agentConnectCatalog } from './helpers/agent-connect-catalog.mjs';
import { mount, settle } from './helpers/module-dom.mjs';

test('network errors and timeouts use the matching snapshot until a remote refresh succeeds', async (t) => {
  let now = 1_000;
  let online = false;
  const languages = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const language = new URL(url).pathname.split('/')[2];
    languages.push(language);
    if (!online) {
      if (language === 'en') {
        throw new DOMException('The operation timed out', 'TimeoutError');
      }
      throw new TypeError('Failed to fetch');
    }
    const catalog = agentConnectCatalog(language);
    catalog.mainstream.find(({ id }) => id === 'codex').name = 'Codex Updated';
    return Response.json(catalog);
  });
  await initI18n('zh');
  const view = createElement(AgentConnect, { apiKey: 'synthetic-key' });
  let host = await mount(view);
  const checkSnapshot = async (language) => {
    assert.equal(host.container.querySelector('[role="alert"]'), null);
    assert.match(
      host.container.querySelector('code').textContent,
      new RegExp(`--lang ${language} --harness codex,cli`),
    );
    await host.render(
      createElement(AgentConnect, {
        apiKey: 'synthetic-key',
        selectedId: 'antigravity',
      }),
    );
    assert.match(
      host.container.querySelector('code').textContent,
      new RegExp(`--lang ${language} --harness antigravity,cli`),
    );
    await host.render(view);
  };
  try {
    await checkSnapshot('zh');
    await act(() => initI18n('en'));
    await settle();
    await checkSnapshot('en');

    await host.unmount();
    now += 5 * 60_000 + 1;
    online = true;
    host = await mount(view);
    assert.equal(
      host.container.querySelector('[aria-pressed="true"]').textContent,
      'Codex Updated',
    );
    assert.deepEqual(languages, ['zh', 'en', 'en']);
  } finally {
    await host.unmount();
  }
});
