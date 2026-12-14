import assert from 'node:assert/strict';
import { test } from 'node:test';
import { click } from './helpers/command-console-dom.mjs';
import { mount } from './helpers/console-dom.mjs';

test('Console passes live availability and session controls to the VikingBot view', async () => {
  const copied = [];
  const opened = [];
  const id = 'session_2026111100000_6c4ebf';
  const uri = 'viking://session/' + id;
  const conversation = {
    messages: [],
    // Use the host slot so this Node test does not render Ark's browser composer.
    slots: { composer: false },
    onCopy: (text) => copied.push(text),
    sessions: {
      activeKey: id,
      currentUri: uri,
      items: [],
      onActiveChange() {},
      onNew() {},
    },
  };
  const host = await mount(
    async () => assert.fail('VikingBot status belongs to the host'),
    {
      defaultMode: 'conversation',
      conversation: {
        ...conversation,
        unavailable: true,
        unavailableMessage: 'Bot configuration failed',
      },
      onOpenUri: (value) => opened.push(value),
    },
  );
  try {
    const hint = () =>
      host.container.querySelector('.ov-viking-bot__unavailable');
    assert.equal(hint()?.textContent, 'Bot configuration failed');
    assert.equal(
      host.container
        .querySelector('.ov-viking-bot__session-meta code')
        .getAttribute('aria-label'),
      id,
    );
    await host.press('Copy session ID');
    await click(
      host.container.querySelector(
        'a[aria-label="Locate session in the file browser"]',
      ),
    );
    assert.deepEqual(copied, [id]);
    assert.deepEqual(opened, [uri]);
    await host.render({
      defaultMode: 'conversation',
      conversation: { ...conversation, unavailable: false },
    });
    assert.equal(hint(), null);
  } finally {
    await host.dispose();
  }
});
