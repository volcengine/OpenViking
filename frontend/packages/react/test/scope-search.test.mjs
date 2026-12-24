import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';

test('with three required inputs, local search filters descriptions and preserves the selected ID', async () => {
  const items = Array.from({ length: 11 }, (_, i) => ({
    id: String(i),
    label: 'Space ' + i,
    description: i === 7 ? 'Shared research' : 'Other',
  }));
  const selected = [];
  const view = await mount(
    h(ScopeCascade, {
      levels: [
        {
          options: items,
          selectedKey: '0',
          onSelectionChange: (key) => selected.push(key),
        },
      ],
    }),
  );
  try {
    const trigger = view.container.querySelector('button');
    await act(() => trigger.click());
    const input = view.container.querySelector('input');
    await typeQuery(input, 'research');
    const hits = view.container.querySelectorAll('[role="option"]');
    assert.equal(hits.length, 1);
    assert.match(hits[0].textContent, /Space 7/);
    assert.match(trigger.textContent, /Space 0/);
    assert.deepEqual(selected, []);
    await act(() => hits[0].click());
    assert.deepEqual(selected, ['7']);
    assert.equal(document.activeElement, trigger);
  } finally {
    await view.unmount();
  }
});

async function typeQuery(input, value) {
  await act(() => {
    Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    ).set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

test('typing in a custom panel keeps focus and highlights every hit without changing the host selection', async () => {
  const options = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Beta beta' },
    ...Array.from({ length: 9 }, (_, i) => ({ id: String(i), label: 'Other' })),
  ];
  const panel = ({ search, list }) => h('section', null, search, list);
  const render = () =>
    h(ScopeCascade, {
      levels: [
        {
          options,
          selectedKey: 'a',
          onSelectionChange() {
            assert.fail('Only explicit selection can switch identity');
          },
          slots: {
            panel,
          },
        },
      ],
    });
  const view = await mount(render());
  try {
    const trigger = view.container.querySelector('button');
    await act(() => trigger.click());
    const input = view.container.querySelector('input');
    await typeQuery(input, 'missing');
    assert.equal(view.container.querySelector('[role=option]'), null);
    await view.render(render());
    assert.equal(document.activeElement, input);
    await typeQuery(input, '  BeT  ');
    assert.deepEqual(
      [...view.container.querySelectorAll('mark')].map((m) => m.textContent),
      ['Bet', 'bet'],
    );
    assert.equal(view.container.querySelector('[aria-selected=true]'), null);
    assert.equal(trigger.textContent, 'Alpha');
    await act(() => trigger.click());
    await act(() => trigger.click());
    assert.equal(view.container.querySelector('input').value, '');
  } finally {
    await view.unmount();
  }
});

test('switching to host levels cancels automatic loading and never selects a replacement identity', async () => {
  let signal;
  let finish;
  const calls = [];
  const view = await mount(
    h(ScopeCascade, {
      loaders: {
        loadLibraries(s) {
          signal = s;
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
        async loadSpaces() {
          calls.push('spaces');
          return [];
        },
        async loadUsers() {
          return [];
        },
      },
    }),
  );
  try {
    const current = {
      trigger: { label: 'Existing' },
      options: [{ id: 'a', label: 'Other' }],
      selectedKey: 'b',
      onSelectionChange: (id) => calls.push(id),
    };
    const render = (levels) => view.render(h(ScopeCascade, { levels }));
    await render([{ trigger: { label: 'Fixed' } }, current]);
    assert.equal(signal.aborted, true);
    await act(async () => finish([{ id: 'old', label: 'Stale' }]));
    const button = view.container.querySelector('button');
    assert.equal(button.textContent, 'Existing');
    await act(() => button.click());
    await act(() => view.container.querySelector('[role=option]').click());
    assert.deepEqual(calls, ['a']);
    assert.equal(button.textContent, 'Existing');
    await render([current]);
    assert.equal(view.container.querySelectorAll('button').length, 1);
    assert.equal(view.container.textContent, 'Existing');
  } finally {
    await view.unmount();
  }
});
