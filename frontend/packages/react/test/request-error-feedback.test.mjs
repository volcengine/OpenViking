import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, StrictMode, useState } from 'react';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mount } from './helpers/module-dom.mjs';
import { notificationError } from './helpers/feedback-dom.mjs';
import { getI18n, initI18n } from './helpers/internal-i18n.mjs';
const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { OpenVikingProvider, useOvClient } = await load('provider');
const { ErrorNotification } = await load('error-feedback');
const spec = { method: 'POST', path: '/example' };
let rejected;
let clientIdentity;
function Requester({ local = false, signal }) {
  const client = useOvClient(local ? 'local' : 'default');
  clientIdentity = client;
  const [error, setError] = useState();
  const content = h(
    'button',
    {
      onClick: async () => {
        try {
          await client.request({ ...spec, options: { signal } });
        } catch (reason) {
          rejected = reason;
          setError(reason);
        }
      },
    },
    'Request',
  );
  return h(
    'section',
    null,
    h('p', null, 'Normal content'),
    content,
    error &&
      h(
        ErrorNotification,
        { title: 'Existing failure', error, identity: error },
        error.message,
      ),
  );
}
const response = () =>
  new Response(
    JSON.stringify({
      status: 'error',
      error: { code: 'DEMO_ERROR', message: 'Backend reason' },
    }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'request-copy-42',
      },
    },
  );
const click = async () =>
  act(async () =>
    [...document.querySelectorAll('button')]
      .find((node) => node.textContent === 'Request')
      .click(),
  );
const tree = (props = {}, children = h(Requester)) =>
  h(
    StrictMode,
    null,
    h(OpenVikingProvider, { fetch: response, ...props }, children),
  );

test('Provider feedback needs no per-call presentation and does not duplicate existing error views', async () => {
  await initI18n('zh');
  const copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => copied.push(text) },
  });
  const view = await mount(tree());
  try {
    await click();
    assert.equal(rejected.message, 'Backend reason');
    assert.equal(
      document.querySelectorAll('.ov-notification--error').length,
      1,
    );
    assert.match(notificationError().textContent, /请求失败/);
    assert.match(
      notificationError().querySelector('.ov-notification__content')
        .textContent,
      /Backend reason/,
    );
    assert.equal(
      notificationError().querySelector('.ov-error-notification__meta')
        ?.textContent,
      'Request ID: request-copy-42',
    );
    assert.equal(
      notificationError().querySelector('.ov-notification__actions button')
        ?.textContent,
      '复制错误信息',
    );
    assert.equal(
      view.container.querySelector('p').textContent,
      'Normal content',
    );
    await act(async () =>
      [...document.querySelectorAll('button')]
        .find((node) => node.textContent === '复制错误信息')
        .click(),
    );
    assert.match(copied[0], /Backend reason/);
    assert.match(copied[0], /DEMO_ERROR/);
    assert.match(copied[0], /request-copy-42/);
    const before = clientIdentity;
    await act(() => getI18n().changeLanguage('en'));
    assert.equal(clientIdentity, before);
    assert.match(notificationError().textContent, /Request failed/);
    await act(async () =>
      notificationError().querySelector('.ov-notification__close').click(),
    );
    await act(() => getI18n().changeLanguage('zh'));
    assert.equal(Boolean(notificationError()), false);
  } finally {
    await view.unmount();
  }
});

test('a local error owner keeps its presentation and cancellation stays silent', async () => {
  const controller = new AbortController();
  const view = await mount(tree({}, h(Requester, { local: true })));
  try {
    await click();
    assert.match(notificationError().textContent, /Existing failure/);
    assert.doesNotMatch(notificationError().textContent, /Request failed/);
  } finally {
    await view.unmount();
  }
  const aborted = await mount(
    tree({}, h(Requester, { signal: controller.signal })),
  );
  try {
    await click();
    assert.ok(notificationError());
    await act(async () => controller.abort());
    assert.equal(Boolean(notificationError()), false);
  } finally {
    await aborted.unmount();
  }
});

test('collapsed request notices show how many other errors are hidden', async () => {
  for (const [language, one, three] of [
    ['zh', '还有 1 条通知', '还有 3 条通知'],
    ['en', '1 more notification', '3 more notifications'],
  ]) {
    await initI18n(language);
    let requestNumber = 0;
    const view = await mount(
      tree({
        fetch: async () =>
          Response.json(
            {
              status: 'error',
              error: { message: `Request ${++requestNumber} failed` },
            },
            { status: 503 },
          ),
      }),
    );
    try {
      const hiddenLabel = () =>
        document.querySelector('button.ov-workbench-task-notice-stack__more')
          ?.textContent;
      await click();
      await click();
      assert.equal(hiddenLabel(), one);
      await click();
      await click();
      assert.equal(hiddenLabel(), three);
      if (language === 'en') {
        await act(() => {
          getI18n().addResourceBundle(
            'en',
            'openviking-ui',
            { feedback_more_notices: '{count} more notification(s)' },
            true,
            true,
          );
        });
        assert.equal(hiddenLabel(), three);
      }
    } finally {
      await view.unmount();
    }
  }
  await initI18n('zh');
});
