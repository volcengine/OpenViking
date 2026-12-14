import {
  WikiDashboard,
  act,
  assert,
  conflict,
  h,
  mount,
  settle,
  test,
} from './wiki-dashboard-props-fixture.mjs';

test('a host can supply the expanded details of a conflict', async () => {
  const view = await mount(
    h(WikiDashboard, {
      kind: 'file',
      data: { conflicts: [conflict] },
      slots: {
        conflictDetails: ({ conflict: item }) =>
          h('p', null, `Details for ${item.id}`),
      },
    }),
  );
  try {
    const toggle = view.container.querySelector(
      'article [role="button"][aria-controls]',
    );
    const details = document.getElementById(
      toggle.getAttribute('aria-controls'),
    );
    assert.equal(details.hidden, true);
    await act(async () => toggle.click());
    assert.equal(details.hidden, false);
    assert.equal(details.textContent, 'Details for policy');
  } finally {
    await view.unmount();
  }
});

test('Wiki file operations work without a document URI or displayed path', async () => {
  const events = [];
  const props = {
    kind: 'file',
    data: { conflicts: [conflict] },
    getActions: (item) =>
      ['Edit', 'Inspect'].map((name) => ({
        key: name,
        icon: h('svg', { 'data-action-icon': name }),
        tooltip: name,
        onClick: () => events.push([name, item]),
      })),
    onOpenFile: (...args) => events.push(['open', ...args]),
  };
  const view = await mount(h(WikiDashboard, props));
  assert.equal(
    view.container.querySelector('button[aria-label="Open file"]'),
    null,
  );
  assert.deepEqual(
    [...view.container.querySelectorAll('[data-action-icon]')].map(
      (icon) => icon.dataset.actionIcon,
    ),
    ['Edit', 'Inspect'],
  );
  for (const name of ['Edit', 'Inspect']) {
    await act(async () =>
      view.container.querySelector(`button[aria-label="${name}"]`).click(),
    );
  }
  assert.deepEqual(events, [
    ['Edit', conflict],
    ['Inspect', conflict],
  ]);
  await view.render(
    h(WikiDashboard, {
      ...props,
      data: { ...props.data, path: 'handbook/policy.md' },
    }),
  );
  assert.doesNotMatch(view.container.textContent, /handbook\/policy\.md/);
  await act(async () =>
    view.container.querySelector('button[aria-label="Open file"]').click(),
  );
  assert.equal(events.at(-1).length, 1);
  assert.deepEqual(events.at(-1), ['open']);
  await view.unmount();
});

test('fixed conflicts open repair history without host actions', async () => {
  const fixed = {
    ...conflict,
    id: 'fixed',
    state: 'fixed',
    fixTime: 200,
    fixPlan: 'Unified policy',
  };
  const props = { kind: 'file', data: { conflicts: [conflict, fixed] } };
  const view = await mount(h(WikiDashboard, props));
  try {
    const [pendingRow, fixedRow] = view.container.querySelectorAll('article');
    assert.equal(pendingRow.querySelector('.ov-wiki-dashboard__actions'), null);
    assert.equal(
      fixedRow.querySelector('.ov-wiki-dashboard__issue button'),
      null,
    );
    assert.equal(fixedRow.querySelector('.ov-wiki-dashboard__evidence'), null);
    await act(async () =>
      fixedRow.querySelector('button[aria-label="Repair history"]').click(),
    );
    await settle();
    const summary = document.querySelector(
      '.ov-wiki-dashboard__repair-summary',
    );
    assert.ok(summary);
    assert.match(summary.textContent, /Repair summary/);
    assert.match(summary.textContent, /Unified policy/);
  } finally {
    await view.unmount();
  }
});

test('repair history and host actions coexist for fixed conflicts', async () => {
  const fixed = { ...conflict, state: 'fixed', fixTime: 200 };
  const props = { kind: 'file', data: { conflicts: [fixed] } };
  const events = [];
  const view = await mount(
    h(WikiDashboard, {
      ...props,
      getActions: (item) => [
        {
          key: 'review',
          icon: h('svg'),
          tooltip: 'Host review',
          onClick: () => events.push(item),
        },
      ],
    }),
  );
  const actionLabels = () =>
    [
      ...view.container.querySelectorAll('.ov-wiki-dashboard__actions button'),
    ].map((button) => button.getAttribute('aria-label'));
  try {
    assert.deepEqual(actionLabels(), ['Repair History', 'Host review']);
    await act(async () =>
      view.container.querySelector('button[aria-label="Host review"]').click(),
    );
    assert.deepEqual(events, [fixed]);
    await view.render(h(WikiDashboard, props));
    assert.deepEqual(actionLabels(), ['Repair History']);
  } finally {
    await view.unmount();
  }
});

test('the edit icon invokes the host editor only for enabled pending conflicts', async () => {
  const fixed = { ...conflict, id: 'fixed', state: 'fixed', fixTime: 200 };
  const events = [];
  const props = {
    kind: 'file',
    locale: 'zh-CN',
    data: { path: 'handbook/policy.md', conflicts: [conflict, fixed] },
    onOpenFile: () => events.push('open'),
  };
  const view = await mount(
    h(WikiDashboard, { ...props, onEditConflict: (item) => events.push(item) }),
  );
  const editButtons = () =>
    view.container.querySelectorAll('button[aria-label^="Edit conflict:"]');
  assert.equal(editButtons().length, 1);
  assert.equal(
    editButtons()[0].getAttribute('aria-label'),
    'Edit conflict: Approval policy differs',
  );
  assert.equal(
    view.container.querySelector('button[aria-label="Open file"]'),
    null,
  );
  await act(async () => editButtons()[0].click());
  assert.deepEqual(events, [conflict]);

  await view.render(h(WikiDashboard, { ...props, onEditConflict: null }));
  assert.equal(editButtons().length, 1);
  assert.equal(editButtons()[0].getAttribute('aria-disabled'), 'true');
  await act(async () => editButtons()[0].click());
  assert.deepEqual(events, [conflict]);
  await view.unmount();
});
