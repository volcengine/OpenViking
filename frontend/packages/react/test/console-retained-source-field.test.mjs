import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { act, createElement as h } from 'react';
import { waitForPopup } from './helpers/popup-dom.mjs';
import { mount, ok, settle } from './helpers/module-dom.mjs';

const { Console, OpenVikingProvider, createOvClient, presentCard } =
  await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-overlays.js'))
  );
const { initI18n } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);

test('removing all suggested sources survives mode switches without reapplying suggestions', async () => {
  await initI18n('en');
  const uri = 'viking://resources/suggested';
  let statReads = 0;
  const fetch = async (input) => {
    const url = new URL(input, 'https://ov.test');
    const path = url.pathname;
    if (path.endsWith('/fs/stat')) {
      statReads++;
      return ok({ uri, isDir: true });
    }
    const parent = url.searchParams.get('uri');
    return ok(
      parent === 'viking://'
        ? [{ uri: 'viking://resources', isDir: true }]
        : parent === 'viking://resources'
          ? [{ uri, isDir: true }]
          : [],
    );
  };
  const client = createOvClient({ fetch });
  const interaction = {
    ...presentCard(
      {
        id: 'source',
        cardType: 'compile_source',
        title: 'Source',
        payload: {},
        request: { kind: 'text', question: 'Source' },
      },
      'en-US',
      { client },
      [],
      [uri],
      [],
    ),
    requestKey: 'source',
  };
  const frame = (mode) =>
    h(
      OpenVikingProvider,
      { fetch },
      h(Console, {
        mode,
        onModeChange() {},
        conversation: { messages: [], slots: { composer: false }, interaction },
      }),
    );
  const host = await mount(frame('conversation'));
  const click = async (node) =>
    act(async () => {
      assert.ok(node);
      node.focus();
      node.click();
    });
  try {
    await settle();
    assert.equal(statReads, 1);
    assert.equal(
      host.container.querySelector('.ov-viking-bot__compile-source-tag')
        .textContent,
      uri,
    );
    const trigger = host.container.querySelector('[aria-haspopup="dialog"]');
    await click(trigger);
    await settle();
    const cancel = [
      ...document.querySelectorAll('.ov-context-picker button'),
    ].find((button) => button.textContent === 'Cancel');
    await click(cancel);
    await settle();
    await click(trigger);
    await settle();
    const picker = document.querySelector('.ov-context-picker');
    const selected = picker.querySelector(
      '[role=treeitem][aria-label=suggested] input',
    );
    assert.equal(selected.checked, true);
    await click(selected);
    await click(
      picker.querySelector('.ov-context-picker__actions button:last-child'),
    );
    assert.ok(
      !host.container.querySelector('.ov-viking-bot__compile-source-tag'),
    );
    const readsAfterRemoval = statReads;
    await host.render(frame('command'));
    await waitForPopup(
      () => host.container.querySelector('textarea[name="command"]'),
      'The command editor mounts before returning to the conversation',
    );
    assert.ok(host.container.querySelector('[id$="-conversation"]')?.hidden);
    await host.render(frame('conversation'));
    await settle();
    assert.equal(
      host.container.querySelector('[aria-haspopup="dialog"]') === trigger,
      true,
    );
    assert.ok(
      !host.container.querySelector('.ov-viking-bot__compile-source-tag'),
    );
    assert.equal(statReads, readsAfterRemoval);
  } finally {
    await host.unmount();
  }
});
