import { createElement as h } from 'react';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  act,
  mount,
  ok,
  click,
  button,
  uri,
  parent,
  fixture,
  tree,
  more,
  menuItem,
  dialog,
  openDelete,
} from './helpers/preview-actions-dom.mjs';

test('account changes abort an in-flight deletion and ignore its late success', async () => {
  let resolve;
  const fetch = fixture(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const props = {};
  const view = await mount(tree(fetch, props));
  try {
    await openDelete();
    await click(button('Delete', dialog()));
    const request = fetch.calls.find((call) => call.path === '/api/v1/fs');
    await view.render(tree(fetch, props, 'b'));
    assert.equal(request.init.signal.aborted, true);
    assert.ok(!dialog() || dialog().getAttribute('aria-hidden') === 'true');
    await act(async () => resolve(await ok({ uri })));
    assert.equal(
      fetch.calls.filter((call) => call.path === '/api/v1/fs').length,
      1,
    );
  } finally {
    await view.unmount();
  }
});

const withDisabledLast = (context) => [
  ...context.defaultActions,
  [
    {
      key: 'disabled',
      icon: h('svg'),
      label: 'Disabled',
      disabled: true,
      onClick: () => {},
    },
  ],
];

const pressKey = async (node, value) =>
  act(async () => {
    node.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: value, bubbles: true }),
    );
  });

test('menu keyboard navigation skips disabled commands and Escape restores the trigger', async () => {
  const fetch = fixture(() => ok({ uri }));
  const view = await mount(
    tree(fetch, { previewActions: { items: withDisabledLast } }),
  );
  try {
    const trigger = more();
    await pressKey(trigger, 'ArrowDown');
    assert.equal(document.activeElement === menuItem('Download'), true);
    await pressKey(document.activeElement, 'End');
    assert.equal(document.activeElement === menuItem('Delete'), true);
    await pressKey(document.activeElement, 'ArrowUp');
    assert.equal(document.activeElement === menuItem('Download'), true);
    await pressKey(document.activeElement, 'Escape');
    assert.equal(document.querySelector('[role="menu"]'), null);
    assert.equal(document.activeElement === trigger, true);
    await pressKey(trigger, 'ArrowDown');
    await pressKey(document.activeElement, 'Tab');
    assert.equal(document.querySelector('[role="menu"]'), null);
  } finally {
    await view.unmount();
  }
});

test('mouse-opened menu supports ArrowDown/ArrowUp from trigger and skips aria-disabled copy items', async () => {
  const fetch = fixture(() => ok({ uri }));
  const allDisabled = (context) =>
    withDisabledLast(context).map((group) =>
      group.map((action) => ({ ...action, disabled: true })),
    );
  const view = await mount(
    tree(fetch, { previewActions: { items: withDisabledLast } }),
  );
  try {
    const trigger = more();
    await act(async () => trigger.focus());
    await click(trigger);
    assert.ok(document.querySelector('[role="menu"]'));
    assert.equal(document.activeElement === trigger, true);
    await pressKey(trigger, 'ArrowDown');
    assert.equal(document.activeElement === menuItem('Download'), true);

    await pressKey(document.activeElement, 'Escape');
    assert.equal(document.querySelector('[role="menu"]'), null);
    await act(async () => trigger.focus());
    await click(trigger);
    await pressKey(trigger, 'ArrowUp');
    assert.equal(document.activeElement === menuItem('Delete'), true);

    await pressKey(document.activeElement, 'Tab');
    assert.equal(document.querySelector('[role="menu"]'), null);
    await act(async () => trigger.focus());
    await click(trigger);
    await click(trigger);
    assert.equal(document.querySelector('[role="menu"]'), null);

    await view.render(tree(fetch, { previewActions: { items: allDisabled } }));
    const disabledTrigger = more();
    await act(async () => disabledTrigger.focus());
    await pressKey(disabledTrigger, 'ArrowDown');
    assert.ok(document.querySelector('[role="menu"]'));
    await pressKey(disabledTrigger, 'ArrowUp');
    assert.equal(document.activeElement === disabledTrigger, true);
    await click(disabledTrigger);
    assert.equal(document.querySelector('[role="menu"]'), null);

    await view.render(
      tree(fetch, { previewActions: { items: withDisabledLast } }),
    );
    const reopenedTrigger = more();
    await act(async () => reopenedTrigger.focus());
    await click(reopenedTrigger);
    assert.ok(document.querySelector('[role="menu"]'));
    assert.equal(document.activeElement === reopenedTrigger, true);
    await click(reopenedTrigger);

    let finishCopy;
    const copyPendingItems = (context) => [
      [
        {
          key: 'copy-content',
          icon: h('svg'),
          label: 'Copy content',
          copyFeedback: { successLabel: 'Copied' },
          onClick: () =>
            new Promise((resolve) => {
              finishCopy = resolve;
            }),
        },
        ...context.defaultActions[0],
      ],
    ];
    await view.render(
      tree(fetch, { previewActions: { items: copyPendingItems } }),
    );
    const copyTrigger = more();
    await click(copyTrigger);
    const copyBtn = menuItem('Copy content');
    await click(copyBtn);
    assert.equal(copyBtn.getAttribute('aria-disabled'), 'true');
    await act(async () => copyTrigger.focus());
    await pressKey(copyTrigger, 'ArrowDown');
    assert.equal(document.activeElement === copyTrigger, true);
    await act(async () => finishCopy());
    assert.equal(copyBtn.getAttribute('aria-disabled'), null);
    await pressKey(copyTrigger, 'ArrowDown');
    assert.equal(document.activeElement === copyBtn, true);
  } finally {
    await view.unmount();
  }
});
