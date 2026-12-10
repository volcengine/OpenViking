import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, StrictMode, useState } from 'react';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mount } from './helpers/module-dom.mjs';
import { notificationError } from './helpers/feedback-dom.mjs';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { OpenVikingProvider, useOvClient } = await load('provider');
const { ErrorNotification } = await load('error-feedback');
const { ScopedModal: Modal } = await load('modal');
const spec = { method: 'POST', path: '/example' };

function Requester({ local = false, inModal = false }) {
  const client = useOvClient(local ? 'local' : 'default');
  const [error, setError] = useState();
  const content = h(
    'button',
    {
      onClick: async () => {
        try {
          await client.request(spec);
        } catch (reason) {
          setError(reason);
        }
      },
    },
    'Request',
  );
  return h(
    'section',
    null,
    inModal
      ? h(
          Modal,
          {
            open: true,
            title: 'Edit',
            triggerRef: { current: null },
            onClose() {},
          },
          content,
        )
      : content,
    error &&
      h(
        ErrorNotification,
        { title: 'Existing failure', error, identity: error },
        error.message,
      ),
  );
}

test('an outer request handler contributes feedback to the open Modal focus scope', async () => {
  const response = () =>
    new Response(
      JSON.stringify({
        status: 'error',
        error: { code: 'DEMO_ERROR', message: 'Backend reason' },
      }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    );
  const view = await mount(
    h(
      StrictMode,
      null,
      h(
        OpenVikingProvider,
        { fetch: response },
        h(Requester, { inModal: true }),
      ),
    ),
  );
  try {
    await act(async () =>
      [...document.querySelectorAll('button')]
        .find((node) => node.textContent === 'Request')
        .click(),
    );
    const error = notificationError();
    assert.ok(error);
    assert.match(error.textContent, /Backend reason/);
    assert.ok(error.closest('.arco-modal'));
    assert.equal(
      document.querySelectorAll('.ov-notification--error').length,
      1,
    );
  } finally {
    await view.unmount();
  }
});

test('external onRequestError receives default SDK failures without rendering built-in notification, inherits in nested providers, and respects local feedback mode', async () => {
  const received = [];
  const failFetch = async () =>
    Response.json(
      { status: 'error', error: { code: 'INTERNAL_ERROR', message: 'boom' } },
      { status: 500 },
    );
  const view = await mount(
    h(
      OpenVikingProvider,
      {
        baseURL: 'https://ov.example',
        fetch: failFetch,
        locale: 'en-US',
        onRequestError: (failure) => received.push(failure),
      },
      h(
        OpenVikingProvider,
        { userId: 'nested-user' },
        h(Requester, null),
        h(Requester, { local: true }),
      ),
    ),
  );
  try {
    const buttons = document.querySelectorAll('button');
    assert.equal(buttons.length, 2);
    // default client -> calls external onRequestError, does NOT render built-in ErrorNotification
    await act(async () => {
      buttons[0].click();
      await Promise.resolve();
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].request.path, '/example');
    assert.equal(
      document.querySelectorAll('.ov-notification--error').length,
      0,
    );

    // local client -> keeps its local error presentation without duplicating to external onRequestError
    await act(async () => {
      buttons[1].click();
      await Promise.resolve();
    });
    assert.equal(received.length, 1);
  } finally {
    await view.unmount();
  }
});

test('a nested provider keeps its client when the inherited error callback changes', async () => {
  const clients = [];
  const calls = [];
  const fetch = async () =>
    Response.json(
      { status: 'error', error: { code: 'INTERNAL_ERROR', message: 'failed' } },
      { status: 500 },
    );
  function Probe() {
    clients.push(useOvClient());
    return null;
  }
  const frame = (label) =>
    h(
      OpenVikingProvider,
      { fetch, onRequestError: () => calls.push(label) },
      h(OpenVikingProvider, { userId: 'nested' }, h(Probe)),
    );
  const view = await mount(frame('first'));
  try {
    const first = clients.at(-1);
    await view.render(frame('second'));
    assert.equal(clients.at(-1), first);
    await assert.rejects(first.request(spec));
    assert.deepEqual(calls, ['second']);
  } finally {
    await view.unmount();
  }
});
