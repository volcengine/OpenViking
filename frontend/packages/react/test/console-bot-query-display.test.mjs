import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { act, createElement as h, createRef } from 'react';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { OpenVikingProvider } from '@openviking/react/client';
import { mount, settle } from './helpers/module-dom.mjs';
import { queryConversation } from './helpers/query-conversation.mjs';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { buildVikingBotMessage } = await load('console-bot-message');
const references = [
  {
    type: 'directory',
    uri: 'viking://user/default/sessions',
    name: 'sessions',
  },
  { type: 'file', uri: 'viking://resources/a`b.md', name: 'a`b.md' },
];
test('copy and history preserve the query while references open the selected folder and file preview', async (t) => {
  const { resourceFetch } = await load('query-resources');
  const { useVikingBotChat } = await load('bot-chat-hook');
  const { QueryPreview, harness } = queryConversation({
    useVikingBotChat,
    buildVikingBotMessage,
  });
  t.mock.getter(HTMLElement.prototype, 'offsetHeight', function () {
    return this.getAttribute('role') === 'log' ? 480 : 0;
  });
  const browser = createRef();
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch: resourceFetch, userId: 'default' },
      h(FileBrowser, {
        ref: browser,
        readOnly: true,
        slots: { dashboard: null },
      }),
      h(QueryPreview, {
        onOpenUri: (uri) => {
          void browser.current.openResource(uri);
        },
      }),
    ),
  );
  try {
    const waitFor = async (condition) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (condition()) return;
        await settle();
      }
      assert.fail(
        `Expected query display did not render: ${harness.chat?.error?.message ?? view.container.textContent}`,
      );
    };
    const bubbles = () => [
      ...view.container.querySelectorAll(
        '.ov-viking-bot__user-message-content',
      ),
    ];
    await waitFor(() => bubbles().length === 1 && harness.chat);

    const { query, raw } = harness;
    assert.equal(bubbles()[0].textContent, query);
    const referenceRows = () => [
      ...view.container.querySelectorAll(
        '.ov-viking-bot__user-message-group [data-reference-row]',
      ),
    ];
    assert.equal(referenceRows().length, 1);
    assert.equal(referenceRows()[0].textContent, references[0].uri);
    const referenceLink = referenceRows()[0].querySelector('a[href]');
    assert.ok(referenceLink);
    const selected = () =>
      view.container
        .querySelector('[data-file-tree-row-id][aria-selected="true"]')
        ?.getAttribute('data-file-tree-row-id');
    assert.notEqual(selected(), references[0].uri);
    await act(async () => referenceLink.click());
    await waitFor(() => selected() === references[0].uri);
    assert.equal(harness.opened[0], references[0].uri);
    assert.ok(!referenceRows()[0].closest('.ov-viking-bot__user-bubble'));
    assert.ok(
      referenceRows()[0].compareDocumentPosition(bubbles()[0]) &
        window.Node.DOCUMENT_POSITION_FOLLOWING,
    );
    assert.equal(harness.initial.parts[0].displayText, undefined);
    await act(async () => {
      await harness.chat.send({
        text: query,
        references: harness.references,
        attachments: [],
      });
    });
    await waitFor(() => bubbles().length === 2);
    assert.ok(bubbles().every((bubble) => bubble.textContent === query));
    assert.equal(referenceRows().length, 2);
    assert.equal(harness.requests[0].text, query);
    assert.equal(harness.requests[0].references[0].uri, references[0].uri);
    const persisted = harness.saved
      .filter((message) => message.role === 'user')
      .at(-1);
    assert.equal(persisted.parts[0].text, raw);
    assert.equal(persisted.parts[0].displayText, undefined);
    assert.equal(harness.chat.messages.at(-1).parts[0].text, '收到');
    await act(async () =>
      view.container
        .querySelector('.ov-viking-bot__message--user .ov-viking-bot__copy')
        .click(),
    );
    await waitFor(() => harness.copied.length === 1);
    assert.equal(harness.copied[0], query);
    const historyKey = harness.chat.historyKey;
    await act(async () => harness.chat.reload());
    await waitFor(
      () =>
        harness.chat.historyKey !== historyKey &&
        harness.chat.status === 'idle',
    );
    assert.equal(bubbles().length, 2);
    assert.equal(bubbles()[0].textContent, query);
    assert.equal(referenceRows().length, 2);
    assert.equal(harness.chat.messages[0].parts[0].text, raw);

    await act(async () =>
      harness.chat.setMessages([
        {
          id: 'empty',
          role: 'user',
          parts: [
            { type: 'text', text: buildVikingBotMessage('', references) },
            { type: 'attachment', name: 'notes.pdf' },
          ],
        },
      ]),
    );
    await waitFor(() => view.container.textContent.includes('notes.pdf'));
    assert.equal(bubbles().length, 0);
    assert.equal(referenceRows().length, 2);
    const multiReferenceLinks = referenceRows().map((row) =>
      row.querySelector('a[href]'),
    );
    assert.deepEqual(
      multiReferenceLinks.map((link) => link?.textContent),
      references.map((reference) => reference.uri),
    );
    for (const link of multiReferenceLinks) {
      await act(async () => link.click());
      await settle();
    }
    await waitFor(() => selected() === references[1].uri);
    await waitFor(() =>
      view.container.textContent.includes('reference-preview-fixture'),
    );
    assert.deepEqual(
      Array.from(harness.opened).slice(-references.length),
      references.map((reference) => reference.uri),
    );
    assert.doesNotMatch(
      view.container.textContent,
      /请按“用户问题”|### 引用资料|### 用户问题/,
    );
  } finally {
    await view.unmount();
  }
});
