import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider, useConsole } from './helpers/internal-hooks.mjs';
import { getI18n, initI18n } from './helpers/internal-i18n.mjs';
import { mount } from './helpers/module-dom.mjs';

const changeLanguage = (language) =>
  act(() => getI18n().changeLanguage(language));

test('standalone Console Hook translates existing help and errors without changing data or drafts', async () => {
  await initI18n('zh');
  let state;
  let calls = 0;
  const fetch = async () => {
    calls++;
    return Response.json(
      {
        status: 'error',
        error: { code: 'DENIED', message: 'Host reason 原文' },
      },
      { status: 403 },
    );
  };
  function Demo() {
    state = useConsole();
    return null;
  }
  const view = await mount(
    h(OpenVikingProvider, { baseURL: 'https://demo.invalid', fetch }, h(Demo)),
  );
  try {
    for (const command of ['ov help', 'ov unknown', 'ov read', 'ov health']) {
      await act(() => state.execute(command));
    }
    await act(() => {
      state.setCommand('ov read draft');
      state.setConversationDraft('Conversation 草稿');
    });
    assert.equal(state.records[0].content.sections[0].label, '核心流程');
    assert.match(state.records[1].content.text, /未知命令/);
    assert.match(state.records[2].content.text, /缺少参数 uri/);
    assert.equal(state.records[3].content.text, 'Host reason 原文');
    const serverError = state.error;
    assert.equal(serverError.message, 'Host reason 原文');
    assert.equal(serverError.code, 'DENIED');
    const ids = state.records.map((record) => record.id);
    await changeLanguage('en');
    assert.equal(state.records[0].content.sections[0].label, 'Core workflow');
    assert.match(state.records[1].content.text, /Unknown command/);
    assert.match(state.records[2].content.text, /Missing uri/);
    assert.equal(state.records[3].content.text, 'Host reason 原文');
    assert.equal(state.error, serverError);
    assert.equal(state.command, 'ov read draft');
    assert.equal(state.conversationDraft, 'Conversation 草稿');
    assert.deepEqual(
      state.records.map((record) => record.id),
      ids,
    );
    assert.ok(
      state.records.every((record) => !Object.hasOwn(record, 'localMessage')),
    );
    assert.equal(calls, 1);
  } finally {
    await view.unmount();
  }
});

test('standalone Console Hook localizes exposed generated errors without mutating previous errors', async () => {
  await initI18n('zh');
  let state;
  function Demo() {
    state = useConsole();
    return null;
  }
  const view = await mount(h(Demo));
  try {
    await act(() => state.execute('ov read'));
    const chineseError = state.error;
    const id = state.records[0].id;
    assert.ok(chineseError instanceof Error);
    assert.match(chineseError.message, /缺少参数 uri/);
    assert.equal(chineseError.code, 'missingArgument');
    assert.equal(chineseError.value, 'uri');
    assert.match(chineseError.usage, /ov read <uri>/);
    await changeLanguage('en');
    const englishError = state.error;
    assert.match(englishError.message, /Missing uri/);
    assert.equal(englishError.code, chineseError.code);
    assert.equal(englishError.value, chineseError.value);
    assert.equal(englishError.usage, chineseError.usage);
    assert.match(state.records[0].content.text, /Missing uri/);
    assert.match(chineseError.message, /缺少参数 uri/);
    await view.render(h(Demo));
    assert.equal(state.error, englishError);
    await changeLanguage('zh');
    assert.match(state.error.message, /缺少参数 uri/);
    assert.match(state.records[0].content.text, /缺少参数 uri/);
    assert.match(englishError.message, /Missing uri/);
    assert.equal(state.records[0].id, id);
    assert.equal(state.failedCommand, 'ov read');
  } finally {
    await view.unmount();
  }
});

test('Console relocalizes existing session telemetry without repeating the command', async () => {
  await initI18n('zh');
  let state;
  let calls = 0;
  const telemetry = {
    id: 'session-telemetry',
    summary: { duration_ms: 7 },
  };
  const fetch = async () => {
    calls++;
    return Response.json({
      status: 'ok',
      result: { session_id: 'review' },
      telemetry,
    });
  };
  function Demo() {
    state = useConsole();
    return null;
  }
  const view = await mount(
    h(OpenVikingProvider, { baseURL: 'https://demo.invalid', fetch }, h(Demo)),
  );
  try {
    await act(() => state.execute('ov session new --telemetry'));
    const payload = JSON.stringify(telemetry, null, 2);
    const original = state.records[0];
    assert.deepEqual(original.content.lines, [
      'Session id: review',
      `遥测：${payload}`,
    ]);
    assert.equal(Object.hasOwn(original, 'telemetry'), false);

    await changeLanguage('en');
    assert.deepEqual(state.records[0].content.lines, [
      'Session id: review',
      `Telemetry: ${payload}`,
    ]);
    assert.equal(state.records[0].id, original.id);
    assert.equal(calls, 1);
    assert.equal(original.content.lines.at(-1), `遥测：${payload}`);
  } finally {
    await view.unmount();
  }
});

test('changing language keeps an active request and formats cancellation in the current language', async () => {
  await initI18n('en');
  let state, complete, pending, signal;
  let calls = 0;
  const fetch = (_url, init) => {
    calls++;
    signal = init.signal;
    return new Promise((resolve) => {
      complete = resolve;
    });
  };
  function Demo() {
    state = useConsole();
    return null;
  }
  const view = await mount(
    h(OpenVikingProvider, { baseURL: 'https://demo.invalid', fetch }, h(Demo)),
  );
  try {
    await act(() => {
      pending = state.execute('ov health');
    });
    await changeLanguage('zh');
    assert.equal(calls, 1);
    assert.equal(signal.aborted, false);
    assert.equal(state.isExecuting, true);
    await act(() => state.cancel());
    assert.equal(signal.aborted, true);
    assert.match(state.records[0].content.text, /请求已取消/);
    await changeLanguage('en');
    assert.match(state.records[0].content.text, /Request cancelled/);
    await act(async () => {
      complete(Response.json({ status: 'ok', result: 'late response' }));
      await pending;
    });
    assert.match(state.records[0].content.text, /Request cancelled/);
  } finally {
    await view.unmount();
  }
});
