import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement as h, act } from 'react';
import { Console } from '@openviking/react';
import { mount, settle } from './helpers/module-dom.mjs';

test('minimal Console service sends a real turn without history or a provider', async () => {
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
  // The actual history view uses a CSS-importing renderer. Exercise the
  // same controller that feeds Console, with no browser or native transport.
  const { useConversation } = await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
  );
  let conversation;
  function Probe() {
    conversation = useConversation({ chatOptions: { service } }, () => {});
    return null;
  }
  const view = await mount(h(Probe));
  try {
    await act(async () =>
      conversation.onSend({ text: 'hello', attachments: [] }),
    );
    await settle();
    assert.equal(created, 1);
    assert.deepEqual(requests, [['demo', 'hello']]);
    assert.equal(conversation.messages.at(-1).parts.at(-1).text, 'answer');
    assert.equal(conversation.sessions.items, undefined);
    assert.equal(conversation.sessions.onRemove, undefined);
  } finally {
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
