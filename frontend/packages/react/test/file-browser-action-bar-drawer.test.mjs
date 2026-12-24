import {
  StrictMode,
  act,
  assert,
  click,
  closeButton,
  createElement,
  drawer,
  entry,
  finishTransition,
  mask,
  mount,
  test,
} from './file-browser-action-bar-drawer-fixture.mjs';

test('the connection drawer renders outside clipped hosts and closes via button, mask, and Escape', async () => {
  const host = await mount(createElement(StrictMode, null, entry()));
  const trigger = host.container.querySelector('button');
  try {
    assert.equal(drawer(), null);
    await click(trigger);
    const panel = drawer();
    assert.ok(
      panel && !host.container.contains(panel),
      'the panel escapes clipped hosts',
    );
    assert.equal(
      document.querySelector('dialog'),
      null,
      'no native browser dialog',
    );
    assert.ok(!panel.textContent.includes('drawer-demo-key'));

    await click(closeButton(panel));
    await finishTransition();
    assert.equal(drawer(), null);
    assert.equal(document.activeElement, trigger);

    await click(trigger);
    assert.ok(drawer());
    await click(mask());
    await finishTransition();
    assert.equal(drawer(), null);

    await click(trigger);
    await act(() =>
      drawer().dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Escape',
          keyCode: 27,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await finishTransition();
    assert.equal(drawer(), null);
  } finally {
    await host.unmount();
  }
  assert.equal(drawer(), null);
});

test('separate action bar instances manage their drawers independently', async () => {
  const hosts = [await mount(entry()), await mount(entry())];
  try {
    await click(hosts[0].container.querySelector('button'));
    assert.ok(drawer());
    await click(closeButton());
    await finishTransition();
    assert.equal(drawer(), null);

    await click(hosts[1].container.querySelector('button'));
    assert.ok(drawer());
    await click(closeButton());
    await finishTransition();
    assert.equal(drawer(), null);
  } finally {
    for (const host of hosts) await host.unmount();
  }
});
