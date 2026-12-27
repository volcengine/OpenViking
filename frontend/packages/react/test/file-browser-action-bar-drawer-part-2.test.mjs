import {
  act,
  assert,
  click,
  drawer,
  entry,
  finishTransition,
  mount,
  settle,
  test,
} from './file-browser-action-bar-drawer-fixture.mjs';

test('descendant Escape handler runs before the drawer closes', async () => {
  let calls = 0;
  const host = await mount(
    entry({
      onKeyDown(event) {
        calls++;
        event.stopPropagation();
      },
    }),
  );
  try {
    await click(host.container.querySelector('button'));
    await settle();
    const selectedTab = drawer()?.querySelector(
      '.ov-agent-connect [role="tab"][aria-selected="true"]',
    );
    assert.ok(selectedTab, 'the AgentConnect catalog has rendered its tabs');
    await act(() =>
      selectedTab.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await finishTransition();
    assert.equal(calls, 1);
    assert.ok(drawer());
  } finally {
    await host.unmount();
  }
});
