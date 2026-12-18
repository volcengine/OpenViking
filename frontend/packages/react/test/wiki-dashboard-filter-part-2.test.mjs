import {
  WikiDashboard,
  act,
  assert,
  h,
  mount,
  test,
} from './wiki-dashboard-filter-fixture.mjs';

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
