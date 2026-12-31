import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h } from 'react';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mount, settle } from './helpers/module-dom.mjs';
import { act } from './helpers/command-console-dom.mjs';
import { Console } from '@openviking/react/modules/console';
import { OpenVikingProvider } from '@openviking/react/client';

const { useConversation } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
);
const service = {
  async createSession() {
    return { id: 'one', title: 'one' };
  },
  async *stream() {
    yield { type: 'complete', text: 'answer' };
  },
};

test('a chat-only revision changes the list identity and the terminal scope alone does not', async () => {
  let view;
  function Panel({ revision, terminal }) {
    view = useConversation(
      { scopeKey: terminal, chatOptions: { scopeKey: revision, service } },
      () => {},
    );
    return null;
  }
  const host = await mount(h(Panel, { revision: 'a', terminal: 'main' }));
  try {
    const key = view.listKey;
    await host.render(h(Panel, { revision: 'b', terminal: 'main' }));
    assert.notEqual(view.listKey, key);
    const next = view.listKey;
    await host.render(h(Panel, { revision: 'b', terminal: 'other' }));
    assert.equal(view.listKey, next);
  } finally {
    await host.unmount();
  }
});

test('observing a built-in quick input cannot take ownership of draft insertion', async () => {
  const selected = [],
    edits = [];
  let view;
  function Panel() {
    view = useConversation(
      {
        chatOptions: {
          service,
          onQuickInputUsed: (input) => selected.push(input.id),
        },
        conversation: {
          draft: '',
          onDraftChange: (value) => edits.push(value),
        },
      },
      () => {},
    );
    return null;
  }
  const host = await mount(h(Panel));
  try {
    await settle();
    const input = view.quickInputs[0];
    await act(async () => {
      view.onQuickInputSelect(input);
      view.onQuickInputUsed?.(input);
    });
    assert.deepEqual(edits, [input.prompt]);
    assert.deepEqual(selected, [input.id]);
  } finally {
    await host.unmount();
  }
});

test('host-owned history does not contact a managed chat service, even with an empty list', async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    throw new Error('unexpected request');
  };
  const host = await mount(
    h(
      OpenVikingProvider,
      { fetch },
      h(Console, {
        modes: ['conversation'],
        conversation: { messages: [], slots: { composer: false } },
      }),
    ),
  );
  try {
    await settle();
    assert.deepEqual(calls, []);
    assert.ok(host.container.querySelector('.ov-viking-bot'));
  } finally {
    await host.unmount();
  }
});

test('only public root attributes reach the console element', async () => {
  const keys = [];
  const v = await mount(
    h(Console, {
      id: 'surface',
      role: 'region',
      className: 'custom',
      'aria-label': 'Workbench',
      'data-state': 'ready',
      modes: [],
      labels: { description: 'old' },
      commandTaskNotificationsDisabled: true,
      onTaskTrackingChange() {},
      onKeyDown: (e) => keys.push(e.key),
    }),
  );
  try {
    const root = v.container.querySelector('#surface');
    assert.ok(root.classList.contains('custom'));
    assert.equal(root.getAttribute('aria-label'), 'Workbench');
    assert.equal(root.dataset.state, 'ready');
    assert.equal(root.hasAttribute('labels'), false);
    await act(async () =>
      root.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    assert.deepEqual(keys, ['Enter']);
  } finally {
    await v.unmount();
  }
});

test('changing to an external transcript releases managed handles and subscriptions', async () => {
  const replaceRef = { current: null };
  const calls = [];
  const chatOptions = {
    service,
    referenceSelection: { value: [], onChange() {}, replaceRef },
    onSessionStateChange: (value) => calls.push(value),
  };
  const render = (conversation) =>
    h(Console, { modes: ['conversation'], chatOptions, conversation });
  const slots = { composer: false };
  const view = await mount(render({ slots }));
  try {
    assert.equal(typeof replaceRef.current, 'function');
    assert.ok(calls.some((state) => state.ready));
    const previous = calls.length;
    await view.render(render({ messages: [], slots }));
    assert.ok(replaceRef.current === null);
    assert.equal(calls.length, previous);
    await view.render(render({ slots }));
    assert.equal(typeof replaceRef.current, 'function');
    assert.ok(calls.length > previous);
  } finally {
    await view.unmount();
  }
});
