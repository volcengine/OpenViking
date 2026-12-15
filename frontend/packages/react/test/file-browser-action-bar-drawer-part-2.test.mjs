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

for (const handling of ['preventDefault', 'stopPropagation', 'unhandled']) {
  test(`descendant Escape handler runs before the drawer: ${handling}`, async () => {
    let calls = 0;
    const host = await mount(
      entry({
        onKeyDown(event) {
          calls++;
          if (handling !== 'unhandled') event[handling]();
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
      assert.equal(Boolean(drawer()), handling !== 'unhandled');
    } finally {
      await host.unmount();
    }
  });
}

test('a pre-existing host scroll lock is preserved', async () => {
  const original = document.body.style.cssText;
  document.body.style.overflow = 'hidden';
  document.body.style.paddingRight = '13px';
  const host = await mount(entry());
  try {
    await click(host.container.querySelector('button'));
    assert.equal(document.body.style.paddingRight, '13px');
  } finally {
    await host.unmount();
  }
  assert.equal(document.body.style.overflow, 'hidden');
  assert.equal(document.body.style.paddingRight, '13px');
  document.body.style.cssText = original;
});
