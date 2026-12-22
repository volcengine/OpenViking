import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { act } from './helpers/command-console-dom.mjs';

const { useVikingBotChat } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-chat-hook.js'))
);

test('logically unchanged chat options keep one controller and preserve the conversation', async () => {
  let chat;
  let streams = 0;
  const service = {
    createSession: async () => ({ id: 's1', title: 'Session' }),
    loadMessages: async () => [],
    async *stream() {
      streams++;
      yield { type: 'complete', text: 'answer' };
    },
  };
  function Host({ version }) {
    void version;
    chat = useVikingBotChat({ service, initialMessages: [] });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(() => root.render(createElement(Host, { version: 0 })));
    await act(() => chat.send('question'));
    assert.equal(chat.messages.at(-1).parts[0].text, 'answer');
    await act(() => root.render(createElement(Host, { version: 1 })));
    assert.equal(chat.messages.at(-1).parts[0].text, 'answer');
    assert.equal(streams, 1);
  } finally {
    await act(() => root.unmount());
  }
});

test('mounting with a newly allocated abort signal does not trigger a store update loop', async () => {
  let chat;
  function Host() {
    chat = useVikingBotChat({
      requestOptions: { signal: new AbortController().signal },
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(() => root.render(createElement(Host)));
    assert.equal(chat.status, 'idle');
    assert.deepEqual(chat.messages, []);
  } finally {
    await act(() => root.unmount());
  }
});
