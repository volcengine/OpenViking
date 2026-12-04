import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { mount } from './helpers/module-dom.mjs';
import { WikiDashboard } from '@openviking/react/components/wiki-dashboard';

const key = (node, value) =>
  act(async () =>
    node.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: value,
        keyCode: { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 }[value],
        bubbles: true,
        cancelable: true,
      }),
    ),
  );

test('Wiki severity picker supports selection, arrows, Escape, trigger toggle and outside dismissal', async () => {
  const view = await mount(
    h(WikiDashboard, { kind: 'file', data: { conflicts: [] } }),
  );
  const trigger = view.container.querySelector('[aria-haspopup="listbox"]');
  assert.equal(Boolean(view.container.querySelector('select')), false);
  const expanded = () => trigger.getAttribute('aria-expanded') === 'true';
  const activeOption = () =>
    document.querySelector('[role="option"].arco-select-option-hover');

  await act(() => trigger.focus());
  await key(trigger, 'Enter');
  assert.equal(expanded(), true);
  assert.ok(document.querySelector('[role="listbox"]'));
  await key(trigger, 'ArrowDown');
  assert.equal(activeOption()?.textContent, 'High');
  await key(trigger, 'ArrowDown');
  assert.equal(activeOption()?.textContent, 'Medium');
  await key(trigger, 'ArrowUp');
  assert.equal(activeOption()?.textContent, 'High');

  await key(trigger, 'Enter');
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(expanded(), false);
  assert.match(view.container.textContent, /High/);

  await act(() => trigger.click());
  assert.equal(expanded(), true);
  assert.equal(
    document.querySelector('[aria-selected="true"]')?.textContent,
    'High',
  );
  await key(trigger, 'Escape');
  assert.equal(expanded(), false);
  await act(() => trigger.click());
  assert.equal(expanded(), true);
  await act(() => trigger.click());
  assert.equal(expanded(), false);
  await act(() => trigger.click());
  await act(() =>
    document.body.dispatchEvent(
      new window.MouseEvent('mousedown', { bubbles: true }),
    ),
  );
  assert.equal(expanded(), false);
  await view.unmount();
});

test('disabled Wiki actions expose their reason on focus and ignore activation', async () => {
  let calls = 0;
  const conflict = {
    id: 'c',
    matchText: 'text',
    description: 'Conflicting policy',
    reason: 'References disagree',
    severity: 'high',
    state: 'unfixed',
    beginTime: 100,
    fixTime: null,
    fixPlan: '',
    resolutionBasis: '',
    location: { status: 'missing' },
  };
  const view = await mount(
    h(WikiDashboard, {
      kind: 'file',
      data: { conflicts: [conflict] },
      defineActions: () => [
        {
          key: 'edit',
          icon: h('svg'),
          tooltip: 'Read-only document',
          disabled: true,
          onClick: () => {
            calls++;
          },
        },
        {
          key: 'missing',
          icon: h('svg'),
          tooltip: 'No handler',
        },
      ],
    }),
  );
  const button = view.container.querySelector(
    '[aria-label="Read-only document"]',
  );
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(
    view.container
      .querySelector('[aria-label="No handler"]')
      .getAttribute('aria-disabled'),
    'true',
  );
  await act(async () => {
    button.focus();
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  assert.equal(
    document.querySelector('[role="tooltip"]').textContent,
    'Read-only document',
  );
  await act(async () => button.click());
  assert.equal(calls, 0);
  assert.equal(
    Boolean(view.container.querySelector('[aria-expanded="true"]')),
    false,
  );
  await key(button, 'Escape');
  await act(() => new Promise((resolve) => setTimeout(resolve, 130)));
  assert.equal(Boolean(document.querySelector('[role="tooltip"]')), false);
  await view.unmount();
});

test('status and severity filters combine without changing conflict records or action handlers', async () => {
  const base = {
    matchText: 'policy',
    reason: 'References disagree',
    beginTime: 100,
    fixPlan: '',
    resolutionBasis: '',
    location: { status: 'missing' },
  };
  const conflicts = [
    {
      ...base,
      id: 'pending',
      description: 'Pending opinion',
      state: 'unfixed',
      severity: 'high',
      fixTime: null,
      conflictType: 'opinion',
    },
    {
      ...base,
      id: 'human',
      description: 'Manual fact',
      state: 'fixed',
      severity: 'medium',
      fixTime: 110,
      resolvedBy: 'reviewer',
      conflictType: 'fact',
    },
    {
      ...base,
      id: 'system',
      description: 'Automatic fact',
      state: 'fixed',
      severity: 'high',
      fixTime: 120,
      resolutionSource: 'automatic',
      conflictType: 'fact',
    },
  ];
  const calls = [];
  const view = await mount(
    h(WikiDashboard, {
      kind: 'file',
      data: { conflicts },
      defineActions: (item) => [
        {
          key: 'inspect',
          icon: h('svg'),
          tooltip: `Inspect ${item.id}`,
          onClick: () => calls.push(item),
        },
      ],
    }),
  );
  const descriptions = () =>
    [...view.container.querySelectorAll('.ov-wiki-dashboard__issue-title')].map(
      (node) => node.textContent,
    );
  const select = async (selector, label) => {
    const trigger = view.container.querySelector(selector);
    await act(async () => trigger.click());
    const menu = document.getElementById(trigger.getAttribute('aria-controls'));
    const option = [...menu.querySelectorAll('[role="option"]')].find(
      (node) => node.textContent === label,
    );
    assert.ok(option);
    await act(async () => option.click());
  };
  try {
    assert.equal(view.container.querySelector('[aria-pressed]'), null);
    assert.equal(
      view.container.querySelectorAll('[role="combobox"]').length,
      2,
    );
    assert.equal(
      view.container.querySelectorAll('.ov-wiki-dashboard__conflict-type svg')
        .length,
      3,
    );
    await select('.ov-wiki-dashboard__status-filter', 'Fixed');
    assert.deepEqual(descriptions(), ['Manual fact', 'Automatic fact']);
    await act(async () =>
      view.container.querySelector('[aria-label="Inspect human"]').click(),
    );
    assert.equal(calls[0] === conflicts[1], true);
    await select(
      '.ov-wiki-dashboard__severity-filter:not(.ov-wiki-dashboard__status-filter)',
      'High',
    );
    assert.deepEqual(descriptions(), ['Automatic fact']);
    await select('.ov-wiki-dashboard__status-filter', 'Pending');
    assert.deepEqual(descriptions(), ['Pending opinion']);
    await select('.ov-wiki-dashboard__status-filter', 'All');
    assert.deepEqual(descriptions(), ['Pending opinion', 'Automatic fact']);
    await select(
      '.ov-wiki-dashboard__severity-filter:not(.ov-wiki-dashboard__status-filter)',
      'All',
    );
    assert.equal(descriptions().length, 3);
    const toggle = view.container.querySelector(
      '.ov-wiki-dashboard__conflict-row',
    );
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  } finally {
    await view.unmount();
  }
});
