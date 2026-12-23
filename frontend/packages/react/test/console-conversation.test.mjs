import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from './helpers/command-console-dom.mjs';
const { useConversation } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
);
const tick = () => new Promise((resolve) => setImmediate(resolve));

for (const failure of ['session', 'stream']) {
  test(`Console keeps ${failure} failures in the message list and clears accepted drafts`, async () => {
    let view;
    let draft = 'question';
    let fail = true;
    let lists = 0;
    const requests = [];
    const saved = [];
    const service = {
      createSession: async () => {
        if (fail && failure === 'session')
          throw new Error('session creation failed');
        return { id: 'session', title: 'session' };
      },
      loadMessages: async () => [],
      listSessions: async () => {
        lists++;
        return [];
      },
      removeSession: async () => {},
      saveMessage: async (_id, message) => saved.push(message),
      async *stream(input) {
        requests.push(input);
        if (fail) throw new Error('stream failed');
        yield { type: 'complete', text: 'answer' };
      },
    };
    const root = createRoot(document.createElement('div'));
    function Host({ controlled }) {
      view = useConversation(
        {
          chatOptions: { service },
          conversation: controlled ? { messages: [] } : undefined,
        },
        (value) => {
          draft = typeof value === 'function' ? value(draft) : value;
        },
      );
      return null;
    }
    try {
      await act(async () =>
        root.render(createElement(Host, { controlled: true })),
      );
      assert.equal(lists, 0);
      await act(async () =>
        root.render(createElement(Host, { controlled: false })),
      );
      assert.equal(view.onCancel, undefined);
      await act(async () => {
        view.onSend({ text: 'question', attachments: [] });
        await tick();
      });
      assert.equal(draft, '');
      assert.equal(view.sending, false);
      assert.deepEqual(
        view.messages.map((message) => message.role),
        ['user', 'system'],
      );
      assert.match(view.messages[1].parts[0].text, /failed/);
      assert.equal(view.messages[1].tone, 'error');
      assert.equal(view.footer, undefined);
      draft = 'follow-up';
      fail = false;
      await act(async () => {
        view.onSend({ text: 'follow-up', attachments: [] });
        await tick();
      });
      assert.equal(draft, '');
      assert.deepEqual(
        view.messages.map((message) => message.role),
        ['user', 'system', 'user', 'assistant'],
      );
      assert.equal(view.messages[0].parts[0].text, 'question');
      assert.equal(view.messages.at(-1).parts[0].text, 'answer');
      assert.equal(requests.length, failure === 'session' ? 1 : 2);
      assert.match(requests.at(-1).text, /follow-up/);
      assert.equal(requests.at(-1).text.includes('question'), true);
      assert.doesNotMatch(requests.at(-1).text, /failed/);
      assert.deepEqual(
        saved.map((message) => message.role),
        ['user', 'user', 'assistant'],
      );
      assert.deepEqual(
        saved.slice(0, 2).map((message) => message.parts[0].text),
        ['question', 'follow-up'],
      );
    } finally {
      await act(async () => root.unmount());
    }
  });
}

for (const reselected of [false, true]) {
  test(`native Console preserves draft and reference changes across follow-up acceptance (reselected: ${reselected})`, async () => {
    let view;
    let draft = 'question';
    const { promise: streamGate, resolve: advance } = Promise.withResolvers();
    const { promise: ackGate, resolve: accept } = Promise.withResolvers();
    let reject = true;
    let selectReferences;
    const original = { uri: 'viking://resources/original.md', type: 'file' };
    const added = { uri: 'viking://resources/added.md', type: 'file' };
    const service = {
      createSession: async () => ({ id: 's', title: 's' }),
      loadMessages: async () => [],
      listSessions: async () => [],
      removeSession: async () => {},
      steer: async () => (reject ? { accepted: false } : ackGate),
      async *stream() {
        yield { type: 'reasoning', text: 'before', delta: true };
        await streamGate;
        yield { type: 'iteration', iteration: 2 };
        yield { type: 'complete', text: 'answer' };
      },
    };
    function Host() {
      const [selected, onChange] = useState([]);
      selectReferences = onChange;
      view = useConversation(
        {
          chatOptions: {
            service,
            referenceSelection: { value: selected, onChange },
          },
        },
        (next) => {
          draft = typeof next === 'function' ? next(draft) : next;
        },
      );
      return null;
    }
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(createElement(Host)));
      await act(async () => {
        view.onSend({ text: 'question', attachments: [] });
        await tick();
      });
      assert.equal(draft, '');
      assert.equal(view.canSendWhileStreaming, true);
      await act(async () => selectReferences([original]));
      const sendFollowUp = () =>
        view.onSend({
          text: 'follow',
          attachments: [],
          references: view.references.value,
        });
      draft = 'follow';
      await act(async () => {
        sendFollowUp();
        await tick();
      });
      assert.equal(draft, 'follow');
      assert.deepEqual(view.references.value, [original]);
      assert.equal(
        view.messages.filter((item) => item.role === 'user').length,
        1,
      );
      reject = false;
      await act(sendFollowUp);
      assert.equal(view.submitting, true);
      if (reselected) await act(async () => selectReferences([added]));
      await act(async () => selectReferences([{ ...original }, added]));
      draft = 'new draft';
      await act(async () => {
        accept({ accepted: true });
        await tick();
      });
      assert.equal(view.submitting, false);
      assert.deepEqual(
        view.references.value,
        reselected ? [original, added] : [added],
      );
      assert.equal(draft, 'new draft');
      await act(async () => {
        advance();
        await tick();
      });
      assert.equal(view.sending, false);
      assert.equal(draft, 'new draft');
      assert.deepEqual(
        view.messages.map((item) => item.role),
        ['user', 'assistant', 'user', 'assistant'],
      );
    } finally {
      await act(async () => root.unmount());
    }
  });
}
