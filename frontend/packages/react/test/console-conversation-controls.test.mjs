import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settle } from './helpers/module-dom.mjs';
import { click, key } from './helpers/command-console-dom.mjs';
import { mount } from './helpers/console-dom.mjs';

test('Console passes live availability and session controls to the VikingBot view', async () => {
  const copied = [];
  const opened = [];
  const id = 'session_2026111100000_6c4ebf';
  const uri = 'viking://session/' + id;
  const conversation = {
    messages: [],
    labels: {
      copySessionId: 'fixture-copy-id',
      locateSession: 'fixture-open-session',
    },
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
    await host.press('fixture-copy-id');
    const link = host.container.querySelector(
      'a[aria-label="fixture-open-session"]',
    );
    assert.ok(link);
    assert.equal(link.getAttribute('href'), uri);
    await click(link);
    // The callback can run before an invalid tooltip anchor trips the error boundary.
    assert.ok(
      link.isConnected,
      'Opening a session must leave the conversation mounted',
    );
    assert.ok(document.activeElement === link);
    assert.ok(!link.parentElement.closest('[tabindex="0"]'));
    await settle();
    const hintOpen = () =>
      [...document.querySelectorAll('[role="tooltip"]')].some(
        (node) => node.textContent === conversation.labels.locateSession,
      );
    assert.ok(hintOpen());
    await key(link, 'Escape');
    assert.ok(!hintOpen());
    assert.ok(document.activeElement === link);
    assert.deepEqual(copied, [id]);
    assert.deepEqual(opened, [uri]);
    await host.render({
      defaultMode: 'conversation',
      conversation: { ...conversation, labels: undefined, unavailable: false },
      onOpenUri: (value) => opened.push(value),
    });
    assert.ok(!hint());
    const activeLink = host.container.querySelector(`a[href="${uri}"]`);
    assert.ok(activeLink);
    const accessibleName = activeLink.getAttribute('aria-label')?.trim();
    assert.ok(accessibleName);
    assert.notEqual(accessibleName, conversation.labels.locateSession);
    await click(activeLink);
    assert.deepEqual(opened, [uri, uri]);
    assert.ok(activeLink.isConnected);
  } finally {
    await host.dispose();
  }
});
