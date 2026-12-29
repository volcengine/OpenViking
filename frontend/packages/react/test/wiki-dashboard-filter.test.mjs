import {
  WikiDashboard,
  act,
  assert,
  h,
  key,
  mount,
  test,
} from './wiki-dashboard-filter-fixture.mjs';

test('Wiki severity picker supports selection, arrows, Escape, trigger toggle and outside dismissal', async () => {
  const view = await mount(
    h(WikiDashboard, { kind: 'file', data: { conflicts: [] } }),
  );
  const trigger = view.container.querySelector('[aria-haspopup="listbox"]');
  assert.equal(Boolean(view.container.querySelector('select')), false);
  const expanded = () => trigger.getAttribute('aria-expanded') === 'true';
  const activeOption = () =>
    document.querySelector('.arco-select-option-hover');
  const sendKey = (target, name, keyCode) =>
    act(async () =>
      target.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: name,
          keyCode,
          which: keyCode,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );

  await act(() => trigger.focus());
  await sendKey(trigger, 'Enter', 13);
  assert.equal(expanded(), true);
  assert.ok(document.querySelector('[role="listbox"]'));
  await sendKey(trigger, 'ArrowDown', 40);
  assert.equal(activeOption()?.textContent, 'High');
  await sendKey(trigger, 'ArrowDown', 40);
  assert.equal(activeOption()?.textContent, 'Medium');
  await sendKey(trigger, 'ArrowUp', 38);
  assert.equal(activeOption()?.textContent, 'High');

  await sendKey(trigger, 'Enter', 13);
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.equal(expanded(), false);
  assert.match(view.container.textContent, /High/);

  await act(() => trigger.click());
  assert.equal(expanded(), true);
  assert.equal(
    document.querySelector('[aria-selected="true"]')?.textContent,
    'High',
  );
  await sendKey(trigger, 'Escape', 27);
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
      data: { conflicts: [conflict], path: 'handbook/policy.md' },
      labels: { editConflict: () => 'Read-only document' },
      onEditConflict: null,
      onOpenFile: () => {
        calls++;
      },
    }),
  );
  const button = view.container.querySelector(
    '[aria-label="Read-only document"]',
  );
  assert.equal(button.getAttribute('aria-disabled'), 'true');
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
