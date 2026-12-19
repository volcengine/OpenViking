import {
  WikiDashboard,
  act,
  assert,
  getFileTypeIcon,
  h,
  mount,
  renderMarkup,
  test,
} from './wiki-dashboard-props-fixture.mjs';

test('Wiki directory file icons follow the shared filename mapping', async () => {
  const names = ['handbook/policy.md', 'handbook/guide.pdf'];
  const view = await mount(
    h(WikiDashboard, { kind: 'directory', data: { files: names } }),
  );
  const shape = (svg) =>
    [...svg.querySelectorAll('path')].map((path) => path.getAttribute('d'));
  const expected = (name) => {
    const container = document.createElement('div');
    container.innerHTML = renderMarkup(h(getFileTypeIcon(name)));
    return shape(container);
  };
  assert.deepEqual(
    [...view.container.querySelectorAll('.ov-wiki-dashboard__file-icon')].map(
      shape,
    ),
    names.map(expected),
  );
  await view.unmount();
});

test('Wiki directory callbacks identify the selected file without a current directory URI', async () => {
  const events = [];
  const file = 'handbook/policy.md';
  const view = await mount(
    h(WikiDashboard, {
      kind: 'directory',
      data: { files: [file], conflictFileCount: 1 },
      onOpenDashboard: (value) => events.push(['open', value]),
      defineActions: (value) => [
        {
          key: 'edit',
          icon: h('svg'),
          tooltip: 'Edit file',
          onClick: () => events.push(['edit', value]),
        },
      ],
    }),
  );
  for (const action of view.container.querySelectorAll(
    'li a[href], li button',
  )) {
    await act(async () => action.click());
  }
  assert.deepEqual(events, [
    ['open', file],
    ['edit', file],
  ]);
  await view.unmount();
});
