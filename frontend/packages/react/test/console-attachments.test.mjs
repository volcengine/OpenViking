import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from './helpers/command-console-dom.mjs';

const { useConversation } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
);
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('managed attachments upload, reach chat and discard cancelled uploads', async () => {
  const requests = [];
  const sent = [];
  const service = {
    attachmentUpload: {
      accept: '.txt',
      upload: (file, signal) =>
        new Promise((resolve, reject) =>
          requests.push({ file, signal, resolve, reject }),
        ),
    },
    createSession: async () => ({ id: 'created', title: 'Created' }),
    loadMessages: async () => [],
    listSessions: async () => [],
    removeSession: async () => {},
    async *stream(input) {
      sent.push(input);
      yield { type: 'complete', text: 'answer' };
    },
  };
  let view;
  function Host() {
    // Simulate a JS caller spreading legacy fields over managed chat.
    view = useConversation(
      {
        chatOptions: { service },
        conversation: {
          attachments: [],
          onAddFiles() {
            assert.fail('Service owns uploads');
          },
          onRemoveAttachment() {
            assert.fail('Service owns removal');
          },
          accept: '.ignored',
        },
      },
      () => {},
    );
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const file = new File(['text'], 'notes.txt', { type: 'text/plain' });
  const add = () =>
    act(async () => {
      view.onAddFiles([file, file]);
      await tick();
    });
  try {
    await act(() =>
      root.render(createElement(StrictMode, null, createElement(Host))),
    );
    assert.equal(view.accept, '.txt');
    await add();
    assert.deepEqual(
      view.attachments.map(({ status }) => status),
      ['uploading', 'uploading'],
    );
    await act(async () => {
      requests[0].resolve('temp-id');
      requests[1].reject(new Error('upload rejected'));
      await tick();
    });
    assert.equal(view.attachments[0].uploadId, 'temp-id');
    assert.equal(view.attachments[1].errorMessage, 'upload rejected');
    await act(() => view.onRemoveAttachment(view.attachments[1]));
    await act(async () => {
      view.onSend({ text: '', attachments: view.attachments });
      await tick();
    });
    assert.equal(sent[0].attachments[0].uploadId, 'temp-id');
    assert.equal(view.attachments.length, 0);
    await add();
    await act(() => view.onRemoveAttachment(view.attachments[0]));
    assert.equal(requests[2].signal.aborted, true);
    await act(() => view.sessions.onNew());
    assert.equal(requests[3].signal.aborted, true);
    await act(async () => {
      requests[2].resolve('discarded');
      requests[3].resolve('discarded');
      await tick();
    });
    assert.equal(view.attachments.length, 0);
  } finally {
    await act(() => root.unmount());
  }
});

// The server appends a request identifier to its message. It is a support handle, not
// something the person uploading a file can act on, and the error object already carries
// it for logging — so it must not reach the message shown in the composer.
//
// 服务端会在消息末尾拼上请求标识。那是排查句柄，上传者用不到，错误对象本身也已带着它供
// 日志使用，因此不应出现在输入框展示的消息里。
test('a failed upload preserves the error message including its server request identifier', async () => {
  const requests = [];
  const service = {
    attachmentUpload: {
      accept: '.txt',
      upload: (file, signal) =>
        new Promise((resolve, reject) =>
          requests.push({ file, signal, resolve, reject }),
        ),
    },
    createSession: async () => ({ id: 'created', title: 'Created' }),
    loadMessages: async () => [],
    listSessions: async () => [],
    removeSession: async () => {},
    async *stream() {
      yield { type: 'complete', text: 'answer' };
    },
  };
  let view;
  function Host() {
    view = useConversation({ chatOptions: { service } }, () => {});
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    await act(() =>
      root.render(createElement(StrictMode, null, createElement(Host))),
    );
    await act(async () => {
      view.onAddFiles([
        new File(['text'], 'notes.txt', { type: 'text/plain' }),
      ]);
      await tick();
    });
    await act(async () => {
      requests[0].reject(
        new Error(
          'file size 48824426 exceeds the limit: archive files up to 200MB, others up to 10MB. Request ID: 0217954344471ABC',
        ),
      );
      await tick();
    });
    const message = view.attachments[0].errorMessage;
    assert.equal(
      message,
      'file size 48824426 exceeds the limit: archive files up to 200MB, others up to 10MB. Request ID: 0217954344471ABC',
    );
  } finally {
    await act(() => root.unmount());
  }
});
