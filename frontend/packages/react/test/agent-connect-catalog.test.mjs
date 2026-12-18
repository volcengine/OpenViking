import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { initI18n } from '@openviking/react/i18n';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import {
  agentConnectCatalog,
  catalogResponse,
} from './helpers/agent-connect-catalog.mjs';
import { mount, settle } from './helpers/module-dom.mjs';

test('the remote catalog loads by language, preserves server order, and can recover after failure', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.body, undefined);
    assert.equal(new URL(url).origin, 'https://docs.openviking.net');
    return new Promise((resolve) => requests.push({ url, resolve }));
  });
  await initI18n('en');
  const host = await mount(
    createElement(AgentConnect, { apiKey: 'test-key-123' }),
  );
  try {
    assert.match(
      host.container.querySelector('[role="status"]').textContent,
      /Loading Agent Access Guide/,
    );
    assert.equal(host.container.querySelectorAll('[role="tab"]').length, 0);
    await act(() => initI18n('zh'));
    assert.match(
      host.container.querySelector('[role="status"]').textContent,
      /正在加载/,
    );
    assert.deepEqual(
      requests.map(({ url }) => new URL(url).pathname),
      ['/agents/en/agent-connect.v1.json', '/agents/zh/agent-connect.v1.json'],
    );

    await act(() => requests[0].resolve(catalogResponse(requests[0].url)));
    assert.equal(host.container.querySelectorAll('[role="tab"]').length, 0);
    const invalidHarness = agentConnectCatalog('zh');
    invalidHarness.mainstream[0].installerHarness = 'claude,cli';
    const invalidCommand = agentConnectCatalog('zh');
    invalidCommand.installerCommand = invalidCommand.installerCommand.replace(
      '{{apiKey}}',
      "'{{apiKey}}'",
    );
    const missingCodex = agentConnectCatalog('zh');
    missingCodex.mainstream = missingCodex.mainstream.filter(
      ({ id }) => id !== 'codex',
    );
    const missingMcp = agentConnectCatalog('zh');
    missingMcp.custom = missingMcp.custom.filter(({ id }) => id !== 'mcp');
    const conflictingGuide = agentConnectCatalog('zh');
    conflictingGuide.mainstream[0].guides = conflictingGuide.custom[1].guides;
    for (const catalog of [
      invalidHarness,
      invalidCommand,
      missingCodex,
      missingMcp,
      conflictingGuide,
    ]) {
      await act(() => requests.at(-1).resolve(Response.json(catalog)));
      await settle();
      assert.match(
        host.container.querySelector('[role="alert"]').textContent,
        /加载失败/,
      );
      await act(() => host.container.querySelector('button').click());
    }
    const validCatalog = agentConnectCatalog('zh');
    validCatalog.labels.title = 'Remote title';
    const hermes = validCatalog.mainstream.find(({ id }) => id === 'hermes');
    hermes.overseas = 'optional';
    hermes.markdown = [
      '# 云服务接入',
      '',
      '## 配置',
      '',
      '3. 选择 **OpenViking Service (VolcEngine Cloud)**。',
      '4. BytePlus 用户使用云服务的 API Key。',
      '5. 保存并退出。',
    ].join('\n');
    await act(() => requests.at(-1).resolve(Response.json(validCatalog)));
    await settle();
    assert.equal(host.container.querySelector('h2').textContent, '连接 Agent');
    const items = [
      ...host.container.querySelectorAll('.ov-agent-connect__item'),
    ];
    assert.deepEqual(items.map((item) => item.textContent).slice(0, 2), [
      'Claude Code',
      'Codex',
    ]);
    assert.equal(items[1].getAttribute('aria-pressed'), 'true');
    const tag = () =>
      host.container.querySelector('.ov-agent-connect__tag')?.textContent;
    assert.equal(tag(), '境外');
    const iconsUrl = 'https://docs.openviking.net/agents/image/agent-connect/';
    assert.equal(items[1].querySelector('img').src, `${iconsUrl}codex.svg`);
    assert.equal(
      host.container.querySelector('.ov-agent-connect__detail img').src,
      `${iconsUrl}codex-detail.svg`,
    );
    await act(() => items[0].click());
    assert.equal(tag(), '境外');
    assert.match(
      host.container.querySelector('code').textContent,
      /--lang zh --harness claude,cli /,
    );
    await host.render(
      createElement(AgentConnect, {
        apiKey: 'test-key-123',
        baseUrl: 'https://stg.example/openviking',
        overseasTagMode: 'never',
      }),
    );
    assert.equal(tag(), undefined);
    await act(() =>
      items.find((item) => item.textContent === 'Hermes').click(),
    );
    assert.equal(tag(), undefined);
    const instructions = host.container.querySelector(
      '.ov-agent-connect__instructions',
    ).textContent;
    assert.match(instructions, /为 Hermes 配置自定义 OpenViking 服务/);
    assert.match(
      instructions,
      /服务地址填写 https:\/\/stg\.example\/openviking/,
    );
    assert.doesNotMatch(instructions, /OPENVIKING_BASE_URL|云服务接入/);
    await host.render(
      createElement(AgentConnect, {
        apiKey: 'test-key-123',
        overseasTagMode: 'always',
      }),
    );
    assert.equal(tag(), '境外');
    await act(() => host.container.querySelectorAll('[role="tab"]')[1].click());
    assert.ok(
      host.container.querySelector('svg.ov-agent-connect__detail-glyph path'),
    );
    assert.match(
      host.container.querySelector('code').textContent,
      /^ov --url /,
    );
    assert.doesNotMatch(host.container.textContent, /test-key-123/);
  } finally {
    await host.unmount();
  }
});
