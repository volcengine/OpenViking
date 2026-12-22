import { initI18n } from '@openviking/react/i18n';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';

const key = (node, value) =>
  act(() => {
    node.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: value,
      }),
    );
  });

const options = [
  { id: 'locked', label: 'Locked', disabled: true },
  { id: 'one', label: 'One' },
  { id: 'two', label: 'Two' },
];

for (const [locale, searchPlaceholder] of [
  ['zh', '搜索'],
  ['en', 'Search'],
]) {
  test(
    'search navigates enabled options without changing identity until confirmed: ' +
      searchPlaceholder,
    async () => {
      await initI18n(locale);
      const changes = [];
      const view = await mount(
        h(ScopeCascade, {
          levels: [
            {
              options: [
                ...options,
                ...Array.from({ length: 8 }, (_, i) => ({
                  id: 'extra' + i,
                  label: 'Extra ' + i,
                  disabled: true,
                })),
              ],
              selectedKey: 'two',

              onSelectionChange: (_, option) => changes.push(option.id),
            },
          ],
        }),
      );
      try {
        const trigger = view.container.querySelector('button');
        await act(() => trigger.click());
        const input = view.container.querySelector('input');
        assert.equal(input.placeholder, searchPlaceholder);
        assert.equal(document.activeElement, input);
        await key(input, 'ArrowDown');
        const first = view.container.querySelectorAll('[role="option"]')[1];
        assert.ok(
          document.activeElement === first,
          'focus skips the disabled option',
        );
        assert.deepEqual(changes, []);
        await key(first, 'Enter');
        assert.deepEqual(changes, ['one']);
        assert.ok(document.activeElement === trigger);
        await act(() => trigger.click());
        await key(document.activeElement, 'Escape');
        assert.ok(document.activeElement === trigger);
        assert.equal(trigger.getAttribute('aria-expanded'), 'false');
      } finally {
        await view.unmount();
      }
    },
  );
}

test('embedded lists keep focus local and ignore nested actions, disabled items and IME confirmation', async () => {
  const changes = [];
  const render = (busy) =>
    h(ScopeCascade, {
      levels: [
        {
          inline: true,
          options,
          selectedKey: 'one',
          busy,
          onSelectionChange: (key, item) => {
            assert.equal(key, item.id);
            changes.push(key);
          },
          renderItem: (option, label) =>
            h('span', null, label, h('button', null, option.id)),
        },
      ],
    });
  const view = await mount(h('section', null, render(false), render(true)));
  try {
    const [list, pending] = view.container.querySelectorAll('[role="listbox"]');
    const [locked, first, last] = list.querySelectorAll('[role="option"]');
    assert.ok(!view.container.contains(document.activeElement));
    await act(() => first.focus());
    await key(first, 'ArrowUp');
    assert.ok(document.activeElement === last);
    await key(last, 'Home');
    assert.ok(document.activeElement === first);
    const button = first.querySelector('button');
    await key(button, 'Enter');
    await act(() => {
      first.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          isComposing: true,
        }),
      );
      button.click();
      locked.click();
      pending.querySelector('[aria-selected="true"]').click();
    });
    await key(locked, ' ');
    assert.deepEqual(changes, []);
    await key(last, ' ');
    assert.deepEqual(changes, ['two']);
  } finally {
    await view.unmount();
  }
});

test('options distinguish a selectable empty list from a fixed label and changes stay controlled', async () => {
  const events = [];
  const render = (items) =>
    h(ScopeCascade, {
      levels: [
        {
          options: items,
          selectedKey: 'one',
          onSelectionChange: (_, option) => events.push(option.id),
        },
      ],
    });
  const view = await mount(render(options));
  try {
    const button = () => view.container.querySelector('button');
    assert.equal(button().textContent, 'One');
    await act(() => button().click());
    await act(() =>
      view.container.querySelectorAll('[role="option"]')[2].click(),
    );
    assert.deepEqual(events, ['two']);
    assert.equal(button().textContent, 'One');
    await view.render(render([]));
    await act(() => button().click());
    assert.ok(view.container.querySelector('[role="dialog"]'));
    await view.render(
      h(ScopeCascade, { levels: [{ trigger: { label: 'Fixed' } }] }),
    );
    assert.equal(button(), null);
    assert.equal(view.container.querySelector('[role="dialog"]'), null);
    assert.equal(view.container.textContent, 'Fixed');
    await view.render(render(options));
    assert.equal(button().getAttribute('aria-expanded'), 'false');
    assert.deepEqual(events, ['two']);
  } finally {
    await view.unmount();
  }
});

test('only the embedded list reports scroll geometry without selecting an option', async () => {
  const seen = [];
  const changes = [];
  const view = await mount(
    h(ScopeCascade, {
      levels: [
        {
          inline: true,
          options,
          selectedKey: 'one',
          onSelectionChange: (id) => changes.push(id),
          onScroll: ({ currentTarget }) => seen.push(currentTarget.scrollTop),
        },
      ],
    }),
  );
  try {
    const list = view.container.querySelector('[role="listbox"]');
    await act(() => {
      list.scrollTop = 120;
      list.dispatchEvent(new window.Event('scroll'));
    });
    assert.deepEqual(seen, [120]);
    assert.deepEqual(changes, []);
  } finally {
    await view.unmount();
  }
});
