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

test('menu keyboard navigation skips disabled commands and Escape restores the trigger', async () => {
  const fetch = fixture(() => ok({ uri }));
  const view = await mount(
    tree(fetch, {
      previewActions: {
        items: (context) => [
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
        ],
      },
    }),
  );
  const key = async (node, value) =>
    act(async () =>
      node.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: value, bubbles: true }),
      ),
    );
  try {
    const trigger = more();
    await key(trigger, 'ArrowDown');
    assert.equal(document.activeElement === menuItem('Download'), true);
    await key(document.activeElement, 'End');
    assert.equal(document.activeElement === menuItem('Delete'), true);
    await key(document.activeElement, 'ArrowUp');
    assert.equal(document.activeElement === menuItem('Download'), true);
    await key(document.activeElement, 'Escape');
    assert.equal(document.querySelector('[role="menu"]'), null);
    assert.equal(document.activeElement === trigger, true);
    await key(trigger, 'ArrowDown');
    await key(document.activeElement, 'Tab');
    assert.equal(document.querySelector('[role="menu"]'), null);
  } finally {
    await view.unmount();
  }
});

test('mouse-opened menu supports ArrowDown/ArrowUp from trigger and clears focus state on close', async () => {
  const fetch = fixture(() => ok({ uri }));
  const disabledLast = (context) => [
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
  const allDisabled = (context) =>
    disabledLast(context).map((group) =>
      group.map((action) => ({ ...action, disabled: true })),
    );
  const view = await mount(
    tree(fetch, { previewActions: { items: disabledLast } }),
  );
  const key = async (node, value) =>
    act(async () => {
      node.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: value, bubbles: true }),
      );
    });
  try {
    const trigger = more();
    await act(async () => trigger.focus());
    await click(trigger);
    assert.ok(document.querySelector('[role="menu"]'));
    assert.equal(document.activeElement === trigger, true);
    await key(trigger, 'ArrowDown');
    assert.equal(document.activeElement === menuItem('Download'), true);

    await key(document.activeElement, 'Escape');
    assert.equal(document.querySelector('[role="menu"]'), null);
    await act(async () => trigger.focus());
    await click(trigger);
    assert.ok(document.querySelector('[role="menu"]'));
    assert.equal(document.activeElement === trigger, true);
    await key(trigger, 'ArrowUp');
    assert.equal(document.activeElement === menuItem('Delete'), true);

    await key(document.activeElement, 'Tab');
    assert.equal(document.querySelector('[role="menu"]'), null);
    await act(async () => trigger.focus());
    await click(trigger);
    assert.ok(document.querySelector('[role="menu"]'));
    assert.equal(document.activeElement === trigger, true);
    await click(trigger);
    assert.equal(document.querySelector('[role="menu"]'), null);

    await view.render(tree(fetch, { previewActions: { items: allDisabled } }));
    const disabledTrigger = more();
    await act(async () => disabledTrigger.focus());
    await key(disabledTrigger, 'ArrowDown');
    assert.ok(document.querySelector('[role="menu"]'));
    await key(disabledTrigger, 'ArrowUp');
    assert.equal(document.activeElement === disabledTrigger, true);
    await click(disabledTrigger);
    assert.equal(document.querySelector('[role="menu"]'), null);

    await view.render(tree(fetch, { previewActions: { items: disabledLast } }));
    const reopenedTrigger = more();
    await act(async () => reopenedTrigger.focus());
    await click(reopenedTrigger);
    assert.ok(document.querySelector('[role="menu"]'));
    assert.equal(document.activeElement === reopenedTrigger, true);
  } finally {
    await view.unmount();
  }
});
