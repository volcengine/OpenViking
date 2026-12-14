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
const { getI18n, initI18n } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);
const wiki = '我要整理一份Wiki。';
const report = '我要整理一份周报/日报，并设置定时更新';
const reportEn = 'I want to create a weekly/daily report and schedule updates';
const reference = {
  name: 'Team',
  uri: 'viking://resources/team',
  type: 'directory',
};

test('Console compile shortcuts fill the draft and leave explicit sending to chat', async () => {
  let view, draft, setDraft, start, finish;
  const requests = [];
  const selections = [];
  const entered = new Promise((resolve) => {
    start = resolve;
  });
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const service = {
    createSession: async () => ({ id: 'session', title: 'Session' }),
    loadMessages: async () => [],
    listSessions: async () => [],
    removeSession: async () => {},
    async *stream(input) {
      requests.push(input);
      start();
      await pending;
      yield { type: 'complete', text: 'Ready' };
    },
  };
  function Host({ conversation, locale }) {
    [draft, setDraft] = useState('');
    view = useConversation(
      {
        locale,
        chatOptions: {
          service,
          onQuickInputSelect: (input) => selections.push(input.id),
        },
        conversation: {
          references: { rows: [], selected: [reference], onChange() {} },
          ...conversation,
        },
      },
      setDraft,
      draft,
    );
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const render = (conversation, locale = 'zh-CN') =>
    act(() => root.render(createElement(Host, { conversation, locale })));
  const choose = (index) =>
    act(() => view.onQuickInputSelect(view.quickInputs[index]));
  try {
    await initI18n('zh');
    await render();
    assert.deepEqual(
      view.quickInputs.map(({ label }) => label),
      ['Wiki', '日报 / 周报'],
    );
    assert.deepEqual(
      view.quickInputs.map(({ description }) => description),
      ['支持指定数据源并编译为Wiki', '支持指定数据源并编译为日报或周报'],
    );
    await choose(0);
    assert.equal(draft, wiki);
    await choose(0);
    assert.equal(draft, wiki);
    await act(() => getI18n().changeLanguage('en'));
    assert.equal(draft, wiki);
    assert.equal(view.quickInputs[1].label, 'Daily / weekly report');
    await choose(1);
    assert.equal(draft, reportEn);
    await act(() => getI18n().changeLanguage('zh'));
    assert.equal(draft, reportEn);
    await choose(1);
    assert.equal(draft, report);
    assert.deepEqual(view.references.selected, [reference]);
    await act(() => setDraft('已有自定义草稿'));
    await choose(0);
    assert.equal(draft, '已有自定义草稿');
    assert.equal(selections.at(-1), 'create-wiki');
    assert.equal(requests.length, 0);

    await act(() => setDraft(''));
    await choose(1);
    await act(async () => {
      view.onSend({ text: draft, attachments: [], references: [reference] });
      await entered;
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].text, report);
    assert.deepEqual(requests[0].references, [reference]);
    assert.deepEqual(view.quickInputs, []);
    assert.equal(draft, '');
    await act(async () => {
      finish();
      await new Promise(setImmediate);
    });
    assert.deepEqual(
      view.quickInputs.map(({ label }) => label),
      ['Wiki', '日报 / 周报'],
    );

    const changes = [];
    await render({ draft: '', onDraftChange: (value) => changes.push(value) });
    await choose(0);
    assert.deepEqual(changes, [wiki]);
    assert.equal(draft, '');
    const customSelections = [];
    await render({
      onQuickInputSelect: (input) => customSelections.push(input.id),
    });
    await choose(1);
    assert.deepEqual(customSelections, ['daily-report']);
    assert.equal(selections.at(-1), 'daily-report');
    await render({ quickInputs: [] });
    assert.deepEqual(view.quickInputs, []);
  } finally {
    finish();
    await act(() => root.unmount());
  }
});
