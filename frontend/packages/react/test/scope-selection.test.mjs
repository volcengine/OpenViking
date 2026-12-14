import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import {
  ScopeOptionList,
  ScopeSelector,
} from '@openviking/react/components/scope-switcher';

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

for (const searchPlaceholder of ['选择范围', 'Find a scope']) {
  test(
    'search navigates enabled options without changing identity until confirmed: ' +
      searchPlaceholder,
    async () => {
      const changes = [];
      const view = await mount(
        h(ScopeSelector, {
          kind: 'selectable',
          labels: { searchPlaceholder },
          data: { options, selectedId: 'two', total: 40 },
          actions: {
            onSearchKeywordChange() {},
            onSelect: (option) => changes.push(option.id),
          },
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
    h(ScopeOptionList, {
      options,
      value: 'one',
      busy,
      onChange: (item) => changes.push(item.id),
      renderOption: (option, label) =>
        h('span', null, label, h('button', null, option.id)),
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
