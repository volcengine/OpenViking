import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initI18n } from '@openviking/react/i18n';
import {
  act,
  button,
  click,
  fixture,
  initial,
  level,
  mount,
  open,
  ok,
  tree,
  writes,
} from './helpers/acl-dom.mjs';

const dialogTitle = (dialog) =>
  document.getElementById(dialog.getAttribute('aria-labelledby'))?.textContent;
const findDialog = (title) =>
  [...document.querySelectorAll('[role="dialog"]')].find(
    (dialog) => dialogTitle(dialog) === title,
  ) ?? null;

for (const [locale, read, title, cancel] of [
  ['en-US', 'Can read', 'Stop inheriting parent permissions?', 'Cancel'],
  ['zh-CN', '可阅读', '停止继承上级权限？', '取消'],
])
  test(`${locale} stopping inheritance replaces the list until cancellation`, async () => {
    await initI18n(locale === 'zh-CN' ? 'zh' : 'en');
    const fetch = fixture();
    const view = await mount(tree(fetch, { locale }));
    try {
      const permissions = await open();
      const entries = permissions.querySelector(
        '.ov-file-browser-acl__entries',
      );
      await level('user:alice', read);
      const findConfirmation = () => findDialog(title);
      const confirmation = findConfirmation();
      assert.ok(
        confirmation === permissions,
        'uses the existing permission dialog',
      );
      assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
      assert.equal(entries.isConnected, false);
      assert.equal(document.activeElement.textContent, cancel);
      assert.equal(writes(fetch).length, 0);
      await click(button(cancel, confirmation));
      assert.ok(!findConfirmation());
      assert.ok(permissions.querySelector('.ov-file-browser-acl__entries'));
      assert.ok(
        document.activeElement === permissions.querySelector('h2'),
        'returns focus to the list heading',
      );
      assert.equal(writes(fetch).length, 0);
      await level('user:alice', read);
      await act(() =>
        document.activeElement.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      assert.ok(!findConfirmation());
      assert.ok(permissions.isConnected, 'Escape closes only the confirmation');
      assert.equal(writes(fetch).length, 0);
    } finally {
      await view.unmount();
    }
  });

test('confirming the stop dialog sends the existing restricted request once', async () => {
  await initI18n('en');
  const fetch = fixture();
  const view = await mount(tree(fetch));
  try {
    const permissions = await open();
    await level('user:alice', 'Can read');
    const confirmation = findDialog('Stop inheriting parent permissions?');
    const confirm = button('Confirm', confirmation);
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    assert.equal(writes(fetch).length, 1);
    assert.equal(writes(fetch)[0].init.method, 'PUT');
    assert.deepEqual(writes(fetch)[0].body, {
      uri: 'viking://resources/handbook',
      acl_mode: 'restricted',
      entries: [
        { principal: 'group:research', level: 'read' },
        { principal: 'user:alice', level: 'read' },
        { principal: 'user:bob', level: 'write' },
      ],
    });
    assert.ok(!findDialog('Stop inheriting parent permissions?'));
    assert.ok(permissions.isConnected);
  } finally {
    await view.unmount();
  }
});

test('restoring inheritance keeps the existing single-dialog confirmation', async () => {
  await initI18n('en');
  const fetch = fixture((call) =>
    call.path.endsWith('/acl') && call.init.method === 'GET'
      ? ok({ ...initial(), acl_mode: 'restricted' })
      : undefined,
  );
  const view = await mount(tree(fetch));
  try {
    const permissions = await open();
    await click(button('Restore inheritance', permissions));
    assert.equal(
      dialogTitle(permissions),
      'Restore parent permission inheritance?',
    );
    assert.deepEqual(
      [...permissions.querySelectorAll('h2, h3')].map(
        (heading) => heading.textContent,
      ),
      ['Restore parent permission inheritance?'],
    );
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1);
    await click(button('Cancel', permissions));
    assert.ok(permissions.querySelector('.ov-file-browser-acl__entries'));
    assert.ok(permissions.querySelector('h2') === document.activeElement);
    assert.equal(writes(fetch).length, 0);
  } finally {
    await view.unmount();
  }
});
