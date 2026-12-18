import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { withBundledPreview } from './helpers/bundled-preview.mjs';

const load = (name) =>
  import(pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, `${name}.js`)));
const { buildVikingBotMessage } = await load('console-bot-message');
const fromReact = createRequire(new URL('../package.json', import.meta.url));
const { pluginSvgr } = await import(fromReact.resolve('@rsbuild/plugin-svgr'));
const fromAgentic = createRequire(
  new URL('../../agentic-ui/package.json', import.meta.url),
);
const { pluginLess } = await import(
  fromAgentic.resolve('@rsbuild/plugin-less')
);
const references = [
  {
    type: 'directory',
    uri: 'viking://user/default/sessions',
    name: 'sessions',
  },
  { type: 'file', uri: 'viking://resources/a`b.md', name: 'a`b.md' },
];
test('browser rendering and copy use only the query across initial, submitted and reloaded history', async () => {
  await withBundledPreview(
    'viking-bot-query-display',
    async ({ window }) => {
      const waitFor = async (condition) => {
        for (let attempt = 0; attempt < 200; attempt++) {
          if (condition()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail(
          `Expected query display did not render: ${window.queryDisplayTest?.chat.error?.message ?? window.document.body.textContent}`,
        );
      };
      const bubbles = () => [
        ...window.document.querySelectorAll(
          '.ov-viking-bot__user-message-content',
        ),
      ];
      await waitFor(
        () => bubbles().length === 1 && window.queryDisplayTest?.ready,
      );
      const harness = window.queryDisplayTest;
      const { query, raw } = harness;
      assert.equal(bubbles()[0].textContent, query);
      const referenceRows = () => [
        ...window.document.querySelectorAll(
          '.ov-viking-bot__user-message-group [data-reference-row]',
        ),
      ];
      assert.equal(referenceRows().length, 1);
      assert.equal(referenceRows()[0].textContent, references[0].uri);
      const referenceLink = referenceRows()[0].querySelector('a[href]');
      assert.ok(referenceLink);
      referenceLink.click();
      assert.equal(harness.opened[0], references[0].uri);
      assert.equal(
        referenceRows()[0].closest('.ov-viking-bot__user-bubble'),
        null,
      );
      assert.ok(
        referenceRows()[0].compareDocumentPosition(bubbles()[0]) &
          window.Node.DOCUMENT_POSITION_FOLLOWING,
      );
      assert.equal(harness.initial.parts[0].displayText, undefined);
      await harness.chat.send({
        text: query,
        references: harness.references,
        attachments: [],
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
      window.document
        .querySelector('.ov-viking-bot__message--user .ov-viking-bot__copy')
        .click();
      await waitFor(() => harness.copied.length === 1);
      assert.equal(harness.copied[0], query);
      const historyKey = harness.chat.historyKey;
      await harness.chat.reload();
      await waitFor(
        () =>
          harness.chat.historyKey !== historyKey &&
          harness.chat.status === 'idle',
      );
      assert.equal(bubbles().length, 2);
      assert.equal(bubbles()[0].textContent, query);
      assert.equal(referenceRows().length, 2);
      assert.equal(harness.chat.messages[0].parts[0].text, raw);

      harness.chat.setMessages([
        {
          id: 'empty',
          role: 'user',
          parts: [
            { type: 'text', text: buildVikingBotMessage('', references) },
            { type: 'attachment', name: 'notes.pdf' },
          ],
        },
      ]);
      await waitFor(() =>
        window.document.body.textContent.includes('notes.pdf'),
      );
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
        link.click();
      }
      assert.deepEqual(
        Array.from(harness.opened).slice(-references.length),
        references.map((reference) => reference.uri),
      );
      assert.doesNotMatch(
        window.document.body.textContent,
        /请按“用户问题”|### 引用资料|### 用户问题/,
      );
    },
    {
      plugins: [pluginSvgr({ mixedImport: true }), pluginLess()],
      tools: {
        rspack: {
          resolve: {
            extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
            alias: {
              react$: fromReact.resolve('react'),
              'react/jsx-runtime$': fromReact.resolve('react/jsx-runtime'),
              'react-dom$': fromReact.resolve('react-dom'),
              'react-dom/client$': fromReact.resolve('react-dom/client'),
            },
          },
        },
      },
    },
  );
});
