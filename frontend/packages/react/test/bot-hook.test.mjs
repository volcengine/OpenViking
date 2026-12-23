import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { OpenVikingProvider } from './helpers/internal-hooks.mjs';
import { getI18n, initI18n } from './helpers/internal-i18n.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { useVikingBotChat } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-chat-hook.js'))
);
import { act } from './helpers/command-console-dom.mjs';

test('internal chat survives StrictMode, uses Provider native auth and restores context; language changes preserve content', async () => {
  await initI18n('zh');
  let chat;
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/stream'))
      return new Response(
        'data: {"event":"reasoning_delta","data":"thought"}\n\ndata: {"event":"response","data":"answer"}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    const result = new URL(url, 'https://demo.invalid').pathname.endsWith(
      '/content/read',
    )
      ? JSON.stringify({
          id: 'past',
          role: 'user',
          parts: [{ type: 'text', text: 'original' }],
        })
      : {
          session_id: 's1',
          commit_count: 0,
          uri: 'viking://user/alice/sessions/past-session',
        };
    return Response.json({ status: 'ok', result });
  };
  function Host() {
    chat = useVikingBotChat();
    return null;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = () =>
    act(() =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(
            OpenVikingProvider,
            { fetch, apiKey: 'test-only', userId: 'alice' },
            createElement(Host),
          ),
        ),
      ),
    );
  try {
    await render();
    await act(() => chat.send('question'));
    assert.equal(chat.messages.at(-1).parts[0].text, 'thought');
    assert.equal(chat.messages.at(-1).parts[1].text, 'answer');
    const requests = calls.length;
    await act(() => getI18n().changeLanguage('en'));
    assert.equal(calls.length, requests);
    assert.equal(chat.messages.at(-1).parts[1].text, 'answer');
    assert.equal(calls[0].init.headers['x-api-key'], 'test-only');
    assert.equal(calls[0].init.headers['x-openviking-user'], 'alice');
    await act(() => chat.selectSession('past-session'));
    assert.equal(chat.messages[0].parts[0].text, 'original');
    assert.ok(
      calls.some(({ url }) =>
        new URL(url, 'https://demo.invalid').searchParams
          .get('uri')
          ?.endsWith('/past-session/messages.jsonl'),
      ),
    );
    assert.ok(
      !calls.some(
        ({ url, init }) => url.endsWith('/messages') && init.method === 'GET',
      ),
    );
  } finally {
    await act(() => root.unmount());
  }
});

test('client failure notices follow the shared language without restarting requests and disappear on scope change', async () => {
  await initI18n('zh');
  let chat;
  let creations = 0;
  let streams = 0;
  const service = {
    createSession: async () => ({ id: `s${++creations}`, title: 'Session' }),
    loadMessages: async () => [],
    async *stream() {
      streams++;
      yield { type: 'text', text: 'unfinished content', delta: true };
    },
  };
  function Host({ scopeKey }) {
    chat = useVikingBotChat({ service, scopeKey, initialMessages: [] });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const render = (scopeKey = 'first') =>
    act(() => root.render(createElement(Host, { scopeKey })));
  try {
    await render();
    await act(() => chat.send('original question'));
    const notice = chat.messages.at(-1);
    assert.equal(notice.role, 'system');
    assert.equal(notice.tone, 'error');
    assert.equal(notice.clientError.code, 'BOT_STREAM_TRUNCATED');
    assert.match(notice.parts[0].text, /完成前断开/);
    assert.equal(notice.clientError, chat.error);
    await act(() => getI18n().changeLanguage('en'));
    assert.equal(chat.messages.at(-1).id, notice.id);
    assert.match(chat.messages.at(-1).parts[0].text, /terminal event/);
    assert.equal(chat.messages[0].parts[0].text, 'original question');
    assert.equal(chat.messages[1].parts[0].text, 'unfinished content');
    assert.equal(creations, 1);
    assert.equal(streams, 1);
    await render('second');
    assert.deepEqual(chat.messages, []);
    assert.equal(chat.error, undefined);
  } finally {
    await act(() => root.unmount());
  }
});

test('historical client failure notices follow language changes even after a later send succeeds', async () => {
  await initI18n('zh');
  let chat;
  let streams = 0;
  const service = {
    createSession: async () => ({ id: 's1', title: 'Session' }),
    loadMessages: async () => [],
    async *stream() {
      streams++;
      if (streams === 1) {
        yield { type: 'text', text: 'partial reply', delta: true };
        return;
      }
      yield { type: 'complete', text: 'recovered answer' };
    },
  };
  function Host() {
    chat = useVikingBotChat({ service });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(() => root.render(createElement(Host)));
    await act(() => chat.send('first question'));
    const errorNotice = chat.messages.find((message) => message.clientError);
    assert.ok(errorNotice);
    assert.match(errorNotice.parts[0].text, /完成前断开/);

    await act(() => chat.send('second question'));
    assert.equal(chat.error, undefined);
    assert.equal(chat.messages.at(-1).parts[0].text, 'recovered answer');

    await act(() => getI18n().changeLanguage('en'));
    const updatedNotice = chat.messages.find(
      (message) => message.id === errorNotice.id,
    );
    assert.ok(updatedNotice);
    assert.match(updatedNotice.parts[0].text, /terminal event/);
  } finally {
    await act(() => root.unmount());
  }
});
