import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { initI18n } from '@openviking/react/i18n';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import { agentConnectCatalog } from './helpers/agent-connect-catalog.mjs';
import { mount } from './helpers/module-dom.mjs';

const press = (element) => act(async () => element.click());

test('selection survives a cold locale switch and stays cleared after a catalog refresh removes it', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const requests = [];
  t.mock.method(
    globalThis,
    'fetch',
    (url) => new Promise((resolve) => requests.push({ url, resolve })),
  );
  const en = agentConnectCatalog('en');
  const zh = agentConnectCatalog('zh');
  const mcpIndex = zh.custom.findIndex(({ id }) => id === 'mcp');
  zh.custom.push(...zh.custom.splice(mcpIndex, 1));
  const cli = zh.custom.find(({ id }) => id === 'cli');
  cli.guides[1].label = 'AI Agent 中文指南';
  const respond = (catalog, lang) =>
    act(async () => {
      const request = requests.shift();
      assert.equal(
        new URL(request.url).pathname,
        `/agents/${lang}/agent-connect.v1.json`,
      );
      request.resolve(Response.json(catalog));
    });
  const selections = [];
  const view = (props) =>
    createElement(AgentConnect, {
      apiKey: 'test-key',
      onSelectionChange: (_, { id }) => selections.push(id),
      ...props,
    });
  await initI18n('en');
  const host = await mount(view());
  const { container } = host;
  const item = (name) =>
    [...container.querySelectorAll('.ov-agent-connect__item')].find(
      (button) => button.textContent === name,
    );
  const selected = (className) =>
    container.querySelector(`.${className}[aria-pressed="true"]`)?.textContent;
  const tab = (index) => container.querySelectorAll('[role="tab"]')[index];
  const refresh = async (catalog) => {
    now += 6 * 60_000;
    const subscriber = await mount(view());
    try {
      await respond(catalog, 'zh');
    } finally {
      await subscriber.unmount();
    }
  };
  try {
    await respond(en, 'en');
    assert.equal(tab(0).textContent, 'Connect Existing Agents');
    await press(item('Hermes'));
    await press(tab(1));
    await press(item('CLI'));
    await press(container.querySelectorAll('.ov-agent-connect__guide')[1]);
    assert.equal(selected('ov-agent-connect__guide'), 'Agent');
    await act(() => initI18n('zh'));
    assert.ok(container.querySelector('[role="status"]'));
    await respond(zh, 'zh');
    assert.equal(tab(0).textContent, '接入主流 Agent');
    assert.equal(selected('ov-agent-connect__item'), 'CLI');
    assert.equal(selected('ov-agent-connect__guide'), 'AI Agent 中文指南');
    assert.equal(selections.length, 2);

    const withoutAgentGuide = {
      ...zh,
      custom: zh.custom.map((entry) =>
        entry === cli ? { ...entry, guides: [cli.guides[0]] } : entry,
      ),
    };
    await refresh(withoutAgentGuide);
    assert.equal(selected('ov-agent-connect__guide'), 'Manual');
    await refresh(zh);
    assert.equal(selected('ov-agent-connect__guide'), 'Manual');
    await press(container.querySelectorAll('.ov-agent-connect__guide')[1]);

    const reduced = {
      ...zh,
      mainstream: zh.mainstream.filter(({ id }) => id !== 'hermes'),
      custom: zh.custom.filter(({ id }) => id !== 'cli'),
    };
    await refresh(reduced);
    assert.equal(selected('ov-agent-connect__item'), 'MCP');
    await refresh(zh);
    assert.equal(selected('ov-agent-connect__item'), 'MCP');
    await press(tab(0));
    assert.equal(selected('ov-agent-connect__item'), 'Codex');
    assert.deepEqual(selections, ['hermes', 'cli']);

    await host.render(view({ activeKey: 'custom', selectedKey: 'hermes' }));
    assert.equal(selected('ov-agent-connect__item'), 'MCP');
    await host.render(view({ activeKey: 'custom', selectedKey: 'cli' }));
    assert.equal(selected('ov-agent-connect__item'), 'CLI');
    assert.equal(selected('ov-agent-connect__guide'), 'Manual');
  } finally {
    await host.unmount();
  }
});
