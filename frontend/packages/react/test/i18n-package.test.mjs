import './helpers/browser-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import hostI18next from 'i18next';

test('VikingBot resolves labels for the current language without eager translation', async (t) => {
  const { getI18n, initI18n } = await import('@openviking/react/i18n');
  const translate = t.mock.method(getI18n(), 't');
  try {
    const { VikingBotComposer } =
      await import('@openviking/react/components/viking-bot');
    const { mount, settle } = await import('./helpers/module-dom.mjs');
    const { act, createElement } = await import('react');
    const translatedKeys = translate.mock.calls.map(
      ({ arguments: [key] }) => key,
    );
    assert.deepEqual(
      translatedKeys.filter(
        (key) => typeof key === 'string' && key.startsWith('viking_bot_'),
      ),
      [],
    );
    await initI18n('en');
    const view = await mount(createElement(VikingBotComposer, { onSend() {} }));
    try {
      const send = () =>
        view.container
          .querySelector('.ov-viking-bot__submit')
          ?.getAttribute('aria-label');
      for (let step = 0; step < 120 && !send(); step++) await settle();
      assert.equal(send(), 'Send');
      await act(async () => {
        await getI18n().changeLanguage('zh');
      });
      assert.equal(send(), '发送');
      await act(async () => {
        await getI18n().changeLanguage('en');
      });
      assert.equal(send(), 'Send');
    } finally {
      await view.unmount();
    }
  } finally {
    await initI18n('zh');
  }
});

test('the i18n subpath configures components without changing the host instance', async () => {
  await hostI18next.init({
    lng: 'en',
    ns: ['host'],
    defaultNS: 'host',
    resources: { en: { host: { welcome: 'Host English' } } },
  });
  const hostStore = hostI18next.store;
  const { initI18n, getI18n } = await import('@openviking/react/i18n');
  const root = await import('@openviking/react');
  assert.equal('initI18n' in root, false);
  assert.equal('getI18n' in root, false);
  assert.throws(() => import.meta.resolve('@openviking/react/i18n/instance'), {
    code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  });
  assert.notEqual(getI18n(), hostI18next);
  const initialLanguage = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { getI18n } from '@openviking/react/i18n'; console.log(getI18n().language);",
    ],
    { cwd: import.meta.dirname, encoding: 'utf8' },
  ).trim();
  assert.equal(initialLanguage, 'zh');
  initI18n('en', { immediate: 'Ready' });
  assert.equal(getI18n().isInitialized, true);
  assert.equal(getI18n().t('immediate'), 'Ready');
  assert.equal(getI18n().language, 'en');
  initI18n('zh');
  assert.equal(getI18n().language, 'zh');
  assert.equal(hostI18next.store, hostStore);
  assert.equal(hostI18next.language, 'en');
  assert.equal(hostI18next.options.defaultNS, 'host');
  assert.equal(hostI18next.t('welcome'), 'Host English');
});

test('ErrorContent built-in details labels follow initI18n language switches', async () => {
  const { initI18n } = await import('@openviking/react/i18n');
  const { ErrorContent } =
    await import('@openviking/react/components/error-content');
  const { mount } = await import('./helpers/module-dom.mjs');
  const { act, createElement } = await import('react');
  try {
    await initI18n('en');
    const view = await mount(
      createElement(ErrorContent, {
        size: 'inline-card',
        title: 'Request failed',
        details: 'HTTP 503',
      }),
    );
    try {
      const toggle = () =>
        view.container.querySelector('.ov-error-content__details-toggle');
      assert.equal(toggle()?.textContent, 'View details');
      await act(() => toggle()?.click());
      assert.equal(toggle()?.textContent, 'Hide details');
      assert.equal(
        view.container.querySelector('.ov-error-content__details-title')
          ?.textContent,
        'Diagnostics',
      );
      await act(async () => {
        await initI18n('zh');
      });
      assert.equal(toggle()?.textContent, '收起详情');
      assert.equal(
        view.container.querySelector('.ov-error-content__details-title')
          ?.textContent,
        '诊断信息',
      );
    } finally {
      await view.unmount();
    }
  } finally {
    await initI18n('zh');
  }
});
