import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mockAgentConnectCatalog } from './helpers/agent-connect-catalog.mjs';
import { act, createElement } from 'react';
import { mount, ok } from './helpers/module-dom.mjs';
import { FileBrowserActionBar } from '@openviking/react/components/file-browser-action-bar';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';
import { getI18n, initI18n } from '@openviking/react/i18n';

for (const name of ['MutationObserver', 'HTMLIFrameElement', 'SVGElement'])
  globalThis[name] = window[name];
globalThis.getComputedStyle = window.getComputedStyle.bind(window);

const drawerContent = (trigger) =>
  document.getElementById(trigger.getAttribute('aria-controls'));

for (const module of [false, true]) {
  test(`${module ? 'FileBrowser' : 'FileBrowserActionBar'} keeps its drawer open when the shared language changes`, async (t) => {
    mockAgentConnectCatalog(t);
    await initI18n();
    let imports = 0;
    const render = (locale, labels) => {
      const props = {
        locale,
        agentConnect: { apiKey: 'demo-key' },
        onImportResources: () => imports++,
        renderImportResources: (trigger) =>
          createElement('span', { 'data-import-anchor': '' }, trigger),
        labels: module ? { actionBar: labels } : labels,
      };
      return module
        ? createElement(
            OpenVikingProvider,
            { fetch: () => ok([]) },
            createElement(FileBrowser, props),
          )
        : createElement(FileBrowserActionBar, props);
    };
    const host = await mount(render('zh-CN', { importResources: undefined }));
    const row = () =>
      host.container.querySelector('.ov-file-browser-action-bar');
    const importButton = () =>
      row().querySelector('[data-import-anchor] > button');
    try {
      const trigger = row().querySelector('button');
      assert.equal(trigger.textContent, '连接 Agent');
      assert.equal(importButton().textContent, '导入资源');
      await act(() => trigger.click());
      const content = drawerContent(trigger);
      assert.ok(content);
      assert.equal(trigger.getAttribute('aria-expanded'), 'true');
      assert.equal(content.lang, 'zh-CN');

      await act(() => getI18n().changeLanguage('en'));
      assert.ok(drawerContent(trigger) === content);
      assert.equal(trigger.getAttribute('aria-expanded'), 'true');
      assert.equal(row().querySelector('button').textContent, 'Connect agent');
      assert.equal(importButton().textContent, 'Import resources');
      assert.equal(content.lang, 'en-US');

      await host.render(render('en-US', { importResources: '' }));
      assert.equal(importButton().textContent, '');
      assert.equal(row().querySelector('button').textContent, 'Connect agent');
      await act(() => importButton().click());
      assert.equal(imports, 1);
    } finally {
      await host.unmount();
    }
  });
}

test('AgentConnect in an open drawer follows i18n independently of Provider and module locale', async (t) => {
  mockAgentConnectCatalog(t);
  const fetch = () => ok([]);
  const element = (provider, module) =>
    createElement(
      OpenVikingProvider,
      { locale: provider, fetch },
      createElement(FileBrowser, {
        locale: module,
        agentConnect: { apiKey: 'demo-key' },
      }),
    );
  await initI18n('zh');
  const host = await mount(element('zh-CN'));
  try {
    const trigger = host.container.querySelector(
      '.ov-file-browser-action-bar button',
    );
    assert.equal(trigger.textContent, '连接 Agent');
    await act(async () => trigger.click());
    const content = drawerContent(trigger);
    assert.ok(content);
    const catalog = () => content.querySelector('.ov-agent-connect');
    assert.equal(content.lang, 'zh-CN');
    assert.equal(catalog().querySelector('h2').textContent, '连接 Agent');
    await host.render(element('en-US'));
    assert.ok(drawerContent(trigger) === content);
    assert.equal(content.lang, 'zh-CN');
    assert.equal(catalog().lang, 'zh');
    assert.equal(catalog().querySelector('h2').textContent, '连接 Agent');
    await host.render(element('en-US', 'zh-CN'));
    assert.equal(trigger.textContent, '连接 Agent');
    assert.equal(content.lang, 'zh-CN');
    await act(() => getI18n().changeLanguage('en'));
    assert.equal(trigger.textContent, 'Connect agent');
    assert.ok(drawerContent(trigger) === content);
    assert.equal(content.lang, 'en-US');
    assert.equal(catalog().lang, 'en');
    assert.equal(catalog().querySelector('h2').textContent, 'Connection Agent');
  } finally {
    await host.unmount();
  }
});
