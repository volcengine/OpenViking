import './helpers/arco-node.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, act } from 'react';

import { mount, settle } from './helpers/module-dom.mjs';
import { Console } from '@openviking/react';
import { mountConversation } from './helpers/console-conversation.mjs';

test('Console sends and renders a reply through a custom service without randomUUID, history or a provider', async (t) => {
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
  const { find, submit, container } = await mountConversation(
    t,
    service,
    'test-send',
  );
  const original = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
  try {
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      value: undefined,
    });
    await submit('hello');
    const log = await find('[role="log"]', 'answer');
    assert.equal(created, 1);
    assert.deepEqual(requests, [['demo', 'hello']]);
    assert.match(log.textContent, /hello/);
    assert.ok(!container.querySelector('button[aria-label="test-history"]'));
  } finally {
    if (original) Object.defineProperty(crypto, 'randomUUID', original);
    else delete crypto.randomUUID;
  }
});

for (const [outcome, label] of [
  ['unknown', '发送测试消息'],
  ['accepted', 'Submit fixture'],
]) {
  test(`Console recovers once and avoids replay after a disconnect before the first event (${outcome})`, async (t) => {
    const requests = [];
    let sessions = 0;
    const { find, submit } = await mountConversation(
      t,
      {
        async createSession() {
          if (++sessions === 1) throw new Error('create-offline');
          return { id: 'restored', title: 'restored' };
        },
        async *stream({ text, sessionId }, _signal, onAccepted) {
          requests.push({ text, sessionId });
          if (requests.length === 1) {
            if (outcome === 'accepted') {
              onAccepted();
              throw new Error('check-history');
            }
            throw Object.assign(new Error('check-history'), {
              code: 'BOT_DELIVERY_UNKNOWN',
            });
          }
          yield { type: 'complete', text: 'reply-3' };
        },
      },
      label,
    );
    await submit('turn-1');
    await find('[role="log"]', 'create-offline');
    assert.equal(requests.length, 0);
    await submit('turn-2');
    await find('[role="log"]', 'check-history');
    assert.equal(requests.length, 1);
    assert.match(requests[0].text, /turn-1[\s\S]*turn-2/);
    assert.doesNotMatch(requests[0].text, /create-offline/);
    await submit('turn-3');
    const log = await find('[role="log"]', 'reply-3');
    assert.equal(sessions, 2);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], { text: 'turn-3', sessionId: 'restored' });
    for (const text of ['turn-1', 'turn-2', 'turn-3'])
      assert.ok(log.textContent.includes(text));
  });
}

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
    assert.ok(!item.querySelector('button'));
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
