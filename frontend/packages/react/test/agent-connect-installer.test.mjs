import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { initI18n } from '@openviking/react/i18n';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import { agentConnectCatalog } from './helpers/agent-connect-catalog.mjs';
import { mount } from './helpers/module-dom.mjs';

const hosts = [
  ['qoder', 'Qoder', 'qodercli or qoderclicn'],
  ['codebuddy', 'CodeBuddy', 'new interactive terminal session'],
];

test('new plugin installers use edition-specific catalog instructions and copy the original key', async (t) => {
  const catalog = agentConnectCatalog('en');
  catalog.installerCommand = catalog.installerCommand.replace(
    'curl -fsSL',
    'curl -fsSL --retry 2',
  );
  const workBuddy = {
    ...catalog.mainstream.at(-1),
    id: 'workbuddy',
    name: 'WorkBuddy',
  };
  const installItems = hosts.map(([id, name, restart]) => ({
    id,
    name,
    icon: { file: `${id}.svg` },
    description: `${name} description`,
    tags: ['Plugin'],
    markdown: '',
    guides: [],
    installerHarness: id,
    installerInstructions: {
      personal: `{{command}}\n/agents/en/onboarding.md\n${restart}`,
      enterprise: `{{command}}\n/agents/en/onboarding-team.md\n${restart}`,
    },
  }));
  catalog.mainstream.push(...installItems, workBuddy);
  t.mock.method(globalThis, 'fetch', async () => Response.json(catalog));

  let clipboard = '';
  const events = [];
  let failNext = true;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      async writeText(text) {
        if (failNext) {
          failNext = false;
          throw new Error('Clipboard unavailable');
        }
        clipboard = text;
      },
    },
  });
  const baseUrl = 'https://staging.example/openviking/{{apiKey}}';
  const apiKey = "demo'key${literal}";
  const view = (enterprise) =>
    createElement(AgentConnect, {
      baseUrl,
      apiKey,
      onCopy: (...args) => events.push(args),
      enterprise,
    });
  const click = (target) => act(async () => target.click());
  await initI18n('en', {});
  const host = await mount(view(false));
  try {
    const { container } = host;
    const items = [...container.querySelectorAll('.ov-agent-connect__item')];
    assert.deepEqual(
      items.slice(-4).map((item) => item.textContent),
      ['Doubao Work', 'Qoder', 'CodeBuddy', 'WorkBuddy'],
    );
    for (const enterprise of [false, true]) {
      await host.render(view(enterprise));
      for (const [id, name, restart] of hosts) {
        await click(items.find((item) => item.textContent === name));
        const detail = container.querySelector('.ov-agent-connect__detail');
        assert.equal(detail.querySelector('h3').textContent, `Set Up ${name}`);
        assert.equal(
          detail.querySelector('.ov-agent-connect__tag').textContent,
          'Plugin',
        );
        assert.ok(
          detail.querySelector('img').src.endsWith(`/agent-connect/${id}.svg`),
        );
        const code = detail.querySelector('code');
        assert.match(
          code.textContent,
          new RegExp(`--lang en --harness ${id},cli`),
        );
        const quotedKey = `'demo'"'"'key\${literal}'`;
        assert.ok(!code.textContent.includes(quotedKey));
        await click(detail.querySelector('[aria-label="Show API Key"]'));
        assert.ok(code.textContent.endsWith(`--api-key ${quotedKey}`));
        await click(detail.querySelector('[aria-label="Hide API Key"]'));
        assert.ok(!code.textContent.includes(quotedKey));

        const complete = detail.querySelector('.ov-agent-connect__copy');
        if (failNext) {
          await click(complete);
          assert.deepEqual(events, []);
          assert.equal(complete.textContent, 'Copy failed, please try again');
        }
        await click(complete);
        assert.equal(complete.textContent, 'Copied');
        const full = clipboard;
        assert.deepEqual(events.splice(0), [[]]);
        await click(detail.querySelector('.ov-agent-connect__code-copy'));
        assert.deepEqual(events.splice(0), [[]]);
        assert.match(
          clipboard,
          /^curl -fsSL --retry 2 https:\/\/openviking\.ai\/install /,
        );
        assert.ok(
          clipboard.endsWith(`--url '${baseUrl}' --api-key ${quotedKey}`),
        );
        const guide = enterprise ? 'onboarding-team.md' : 'onboarding.md';
        assert.equal(full, `${clipboard}\n/agents/en/${guide}\n${restart}`);
        assert.ok(
          detail
            .querySelector('.ov-path-copy-status')
            .textContent.includes('bash copied'),
        );
      }
    }
  } finally {
    await host.unmount();
  }
});
