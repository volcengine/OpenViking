import './helpers/arco-node.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, act } from 'react';

import { Console } from '@openviking/react';
import { mount, settle } from './helpers/module-dom.mjs';

test('Console sends and renders a reply over HTTP without randomUUID, history or a provider', async (t) => {
  let created = 0;
  const requests = [];
  const service = {
    async createSession() {
      created++;
      return { id: 'demo', title: 'local' };
    },
    async *stream({ text, sessionId }) {
      requests.push([sessionId, text]);
      yield { type: 'complete', text: 'answer' };
    },
  };
  const view = await mount(
    h(Console, {
      modes: ['conversation'],
      chatOptions: { service },
      conversation: {
        labels: { send: 'test-send', sessionHistory: 'test-history' },
      },
    }),
  );
  // jsdom lacks the Range geometry used when the editor scrolls to a selection.
  window.Range.prototype.getClientRects = () => [];
  window.Range.prototype.getBoundingClientRect = () => new window.DOMRect();
  // The virtualized list needs a visible viewport in jsdom.
  t.mock.getter(HTMLElement.prototype, 'offsetHeight', function () {
    return this.getAttribute('role') === 'log' ? 480 : 0;
  });
  const original = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
  try {
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      value: undefined,
    });
    const find = async (selector, text = '') => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const element = view.container.querySelector(selector);
        if (element?.textContent.includes(text)) return element;
        await settle();
      }
      assert.fail(`Missing ${selector} ${text}`);
    };
    const editor = await find('[role="textbox"][contenteditable]');
    // Let the lazy editor apply its initial value before the first input.
    await settle();
    await act(async () => {
      editor.focus();
      editor.querySelector('p').textContent = 'hello';
      editor.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
    });
    const label = 'test-send',
      sessionHistory = 'test-history';
    const send = await find(`button[aria-label="${label}"]:enabled`);
    await act(async () => send.click());
    const log = await find('[role="log"]', 'answer');
    assert.equal(created, 1);
    assert.deepEqual(requests, [['demo', 'hello']]);
    assert.match(log.textContent, /hello/);
    assert.equal(
      view.container.querySelector(`button[aria-label="${sessionHistory}"]`),
      null,
    );
  } finally {
    delete window.Range.prototype.getClientRects;
    delete window.Range.prototype.getBoundingClientRect;
    if (original) Object.defineProperty(crypto, 'randomUUID', original);
    else delete crypto.randomUUID;
    await view.unmount();
  }
});
test('list-only adapters do not offer unreadable history; read-only history has no deletion', async () => {
  let lists = 0;
  const loaded = [];
  const adapter = {
    async createSession() {
      return { id: 'demo', title: 'local' };
    },
    async *stream() {
      yield { type: 'complete', text: 'reply' };
    },
    async listSessions() {
      lists++;
      return [{ id: 'saved', title: 'fixture history' }];
    },
  };
  const render = (service) => h(Console, { chatOptions: { service } });
  const view = await mount(render(adapter));
  try {
    assert.equal(lists, 0);
    await view.render(
      render({
        ...adapter,
        async loadMessages(id) {
          loaded.push(id);
          return [];
        },
      }),
    );
    await settle();
    assert.ok(lists > 0);
    const history = view.container.querySelector(
      '.ov-viking-bot__header-action[aria-expanded],.ov-viking-bot__header-action[aria-haspopup]',
    );
    assert.ok(history);
    await act(async () => history.click());
    await settle();
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.textContent.includes('fixture history'),
    );
    assert.ok(item);
    assert.equal(item.querySelector('button'), null);
    await act(async () => item.click());
    await settle();
    assert.deepEqual(loaded, ['saved']);
  } finally {
    await view.unmount();
  }
});

test('an external history ID cannot trigger a failed load on a write-only adapter', async () => {
  const { useConversation } = await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
  );
  const seen = [];
  const sessions = {
    activeKey: 'other',
    items: [],
    onActiveChange: (id) => seen.push(id),
    onNew() {},
  };
  const service = {
    async createSession() {
      return { id: 'fresh', title: 'new' };
    },
    async *stream() {
      yield { type: 'complete', text: 'ok' };
    },
  };
  let result;
  function Probe() {
    result = useConversation(
      { chatOptions: { service }, conversation: { sessions } },
      () => {},
    );
    return null;
  }
  const view = await mount(h(Probe));
  try {
    await settle();
    assert.equal(result.sessions.activeKey, undefined);
    assert.equal(result.sessions.items, undefined);
    assert.equal(result.sending, false);
    await act(async () => result.onSend({ text: 'hello', attachments: [] }));
    await settle();
    assert.deepEqual(seen, ['fresh']);
  } finally {
    await view.unmount();
  }
});
