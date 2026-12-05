import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { getI18n, initI18n } from '@openviking/react/i18n';
import {
  DirectoryTour,
  DirectoryTourIntro,
} from '@openviking/react/components/directory-tour';
import { mount } from './helpers/module-dom.mjs';

globalThis.MutationObserver = window.MutationObserver;

test('a portalled tour follows the shared language without restarting its target lookup', async () => {
  await initI18n('en');
  let calls = 0;
  const anchor = document.createElement('div');
  document.body.append(anchor);
  anchor.scrollIntoView = () => {};
  anchor.getBoundingClientRect = () => ({
    left: 10,
    top: 10,
    right: 110,
    bottom: 42,
    width: 100,
    height: 32,
  });
  const locateTarget = async () => {
    calls++;
    return anchor;
  };
  const steps = [
    {
      id: 'host',
      target: 'missing',
      title: 'Host title',
      description: 'Host 原文',
    },
  ];
  const element = (locale, local) =>
    h(
      OpenVikingProvider,
      { locale },
      h(DirectoryTour, {
        open: true,
        locale: local,
        steps,
        locateTarget,
        onClose() {},
        showCloseButton: true,
      }),
    );
  const view = await mount(element('en-US'));
  try {
    const panel = document.querySelector('.ov-directory-tour');
    const close = () => panel.querySelector('button[aria-label]');
    assert.equal(close().getAttribute('aria-label'), 'Close guide');
    await act(() => getI18n().changeLanguage('zh'));
    assert.equal(document.querySelector('.ov-directory-tour'), panel);
    assert.equal(close().getAttribute('aria-label'), '关闭引导');
    assert.match(panel.textContent, /Host title/);
    assert.match(panel.textContent, /Host 原文/);
    await view.render(element('zh-CN', 'en-US'));
    assert.equal(close().getAttribute('aria-label'), '关闭引导');
    await act(() => getI18n().changeLanguage('en'));
    assert.equal(close().getAttribute('aria-label'), 'Close guide');
    assert.equal(calls, 1);
  } finally {
    await view.unmount();
    anchor.remove();
  }
});

test('a tour introduction follows the shared language across formatting locales', async () => {
  await initI18n('zh');
  const element = (locale, local) =>
    h(
      OpenVikingProvider,
      { locale },
      h(DirectoryTourIntro, {
        title: 'Host title',
        description: 'Host 原文',
        locale: local,
      }),
    );
  const view = await mount(element('zh-CN'));
  try {
    assert.equal(view.container.querySelector('button').textContent, '知道了');
    await act(() => getI18n().changeLanguage('en'));
    assert.equal(view.container.querySelector('button').textContent, 'Got it');
    await view.render(element('en-US', 'zh-CN'));
    assert.equal(view.container.querySelector('button').textContent, 'Got it');
    await act(() => getI18n().changeLanguage('zh'));
    assert.equal(view.container.querySelector('button').textContent, '知道了');
    assert.match(view.container.textContent, /Host 原文/);
  } finally {
    await view.unmount();
  }
});
