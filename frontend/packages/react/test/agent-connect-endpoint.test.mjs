import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { initI18n } from '@openviking/react/i18n';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import { mount } from './helpers/module-dom.mjs';
import { mockAgentConnectCatalog } from './helpers/agent-connect-catalog.mjs';

const initialEndpoint = 'https://first.example/openviking';
const custom = 'https://custom.example/openviking';
const byteplus =
  'https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking';
const click = (button) => act(async () => button.click());

test('host endpoint reaches displayed and copied instructions across catalogs and locales', async (t) => {
  mockAgentConnectCatalog(t);
  const copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => copied.push(text) },
  });
  const props = { apiKey: 'test-key', baseUrl: initialEndpoint };
  await initI18n('en');
  const host = await mount(createElement(AgentConnect, props));
  try {
    for (const language of ['en', 'zh']) {
      await act(() => initI18n(language));
      for (const tab of host.container.querySelectorAll(
        '[role="tablist"] > [role="tab"]',
      )) {
        await click(tab);
        for (const item of host.container.querySelectorAll(
          '.ov-agent-connect__item',
        )) {
          await click(item);
          const guides = [
            ...host.container.querySelectorAll(
              '.ov-agent-connect__guides button',
            ),
          ];
          for (const guide of guides.length ? guides : [null]) {
            if (guide) await click(guide);
            const copy = host.container.querySelector(
              '.ov-agent-connect__copy',
            );
            assert.ok(copy, item.textContent);
            await click(copy);
            const text = copied.at(-1);
            assert.ok(text);
            assert.ok(!text.includes(custom), item.textContent);
            // The Doubao connector only asks for a key; it has no endpoint setting.
            if (!/Doubao|豆包/.test(item.textContent)) {
              assert.ok(text.includes(initialEndpoint), item.textContent);
              assert.ok(
                host.container.textContent.includes(initialEndpoint),
                item.textContent,
              );
            }
          }
        }
      }
    }
    for (const baseUrl of [custom, byteplus]) {
      await host.render(createElement(AgentConnect, { ...props, baseUrl }));
      await click(host.container.querySelector('.ov-agent-connect__copy'));
      assert.ok(copied.at(-1).includes(baseUrl));
      assert.ok(!copied.at(-1).includes(initialEndpoint));
    }
  } finally {
    await host.unmount();
  }
});
