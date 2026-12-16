import {
  deferred,
  mount,
  ok,
  recordingFetch,
  settle,
} from './helpers/module-dom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';

for (const name of ['HTMLIFrameElement', 'SVGElement'])
  globalThis[name] = window[name];
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
const find = '/api/v1/search/find';
const scope = 'viking://resources';
const uri = `${scope}/profile.md`;
const requestOptions = { userId: 'search-user' };
const render = (fetch, locale = 'en-US') =>
  h(
    OpenVikingProvider,
    { fetch, baseURL: 'https://ov.test' },
    h(FileBrowser, { locale, rootUri: scope, requestOptions }),
  );
const trigger = () =>
  document.querySelector('.ov-file-browser__search-trigger');
const dialog = () => document.querySelector('.ov-file-browser-search');
const input = () => dialog().querySelector('.ov-file-browser-search__input');
const modeSwitch = () =>
  dialog().querySelector('.ov-file-browser-search__switch');
const calls = (fetch) => fetch.calls.filter((call) => call.path === find);
async function open() {
  await act(async () => {
    trigger().focus();
    trigger().click();
  });
  await settle();
}
async function type(value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    ).set.call(input(), value);
    input().dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
/** 输入之后等过防抖窗口。Waits past the debounce window after typing. */
async function waitForDebounce() {
  await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
  await settle();
}

test('failed searches expose the reason and can retry the same query', async () => {
  let available = false;
  const fetch = recordingFetch((call) => {
    if (call.path !== find) return ok([]);
    return available
      ? ok({ resources: [] })
      : new Response(
          JSON.stringify({
            status: 'error',
            error: { code: 'FAILED', message: 'demo search failed' },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        );
  });
  const view = await mount(render(fetch));
  try {
    await open();
    await type('profile');
    await waitForDebounce();
    await act(() => new Promise((resolve) => setTimeout(resolve, 1100)));
    assert.match(
      dialog().querySelector('[role="alert"]').textContent,
      /demo search failed/,
    );
    assert.match(modeSwitch().getAttribute('aria-label'), /find/);

    available = true;
    await act(async () =>
      [...dialog().querySelectorAll('button')]
        .find((button) => button.textContent === 'Retry')
        .click(),
    );
    await settle();
    assert.equal(calls(fetch).length, 3);
    assert.equal(calls(fetch)[2].body.query, 'profile');
    assert.match(dialog().textContent, /No matching resources/);
    assert.match(modeSwitch().getAttribute('aria-label'), /find/);
  } finally {
    await view.unmount();
  }
});

test('closing cancels the pending search, clears the draft and restores focus', async () => {
  const pending = deferred();
  const fetch = recordingFetch((call) =>
    call.path === find ? pending.promise : ok([]),
  );
  const view = await mount(render(fetch));
  try {
    await open();
    await type('profile');
    await waitForDebounce();
    const signal = calls(fetch)[0].init.signal;
    assert.ok(dialog().querySelector('[aria-busy="true"]'));
    assert.match(modeSwitch().getAttribute('aria-label'), /find/);

    await act(async () =>
      dialog().querySelector('.arco-modal-close-icon button').click(),
    );
    await settle();
    // 退出动画期间保持当前结果，动画结束后才重置并取消请求。
    // The current results stay during the exit transition; the reset and the
    // cancellation follow once it ends.
    assert.equal(signal.aborted, false);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    assert.equal(signal.aborted, true);

    await act(async () => pending.resolve(await ok({ resources: [{ uri }] })));
    assert.equal(document.activeElement === trigger(), true);

    await open();
    assert.equal(input().value, '');
    assert.equal(dialog().querySelector('.ov-file-browser-search__list'), null);
    assert.equal(calls(fetch).length, 1);
  } finally {
    await view.unmount();
  }
});
