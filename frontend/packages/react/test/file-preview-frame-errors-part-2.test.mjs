import {
  act,
  assert,
  frame,
  frameImage,
  media,
  mount,
  openFrames,
  test,
} from './file-preview-frame-errors-fixture.mjs';

test('closing an enlarged frame leaves focus on the thumbnail', async () => {
  const app = await mount(media());
  try {
    await app.event(app.container.querySelector('video'), 'loadedmetadata');
    await openFrames(app);
    const thumbnail = frameImage(app).closest('button');
    thumbnail.focus();
    await app.event(thumbnail, 'click');

    const imageDialog = app.container.querySelector('dialog[open]');
    assert.ok(imageDialog);
    // Native dialogs restore focus before dispatching close. The DOM test
    // helper only dispatches the event, so the thumbnail is already focused.
    await act(() => imageDialog.close());

    assert.equal(imageDialog.open, false);
    assert.ok(
      thumbnail.matches(':focus'),
      'Focus should stay on the thumbnail',
    );
  } finally {
    await app.dispose();
  }
});

test('the frame dialog navigates readable frames without reopening or wrapping', async () => {
  const last = { id: 'last', name: 'Last frame', src: '/last.jpg' };
  const app = await mount(
    media({ frames: [frame, { id: 'pending', name: 'Pending frame' }, last] }),
  );
  try {
    await openFrames(app);
    await app.event(frameImage(app).closest('button'), 'click');
    const dialog = app.container.querySelector('dialog[open]');
    const previous = dialog.querySelector('[aria-label="Previous image"]');
    const next = dialog.querySelector('[aria-label="Next image"]');

    assert.equal(previous.getAttribute('aria-disabled'), 'true');
    await app.event(next, 'click');
    assert.equal(app.container.querySelector('dialog[open]'), dialog);
    assert.equal(dialog.querySelector('img').alt, last.name);
    assert.equal(next.getAttribute('aria-disabled'), 'true');
    await act(() =>
      dialog.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'ArrowLeft',
          bubbles: true,
        }),
      ),
    );
    assert.equal(dialog.querySelector('img').alt, frame.name);
  } finally {
    await app.dispose();
  }
});

test('video preview pauses transcript scrolling on hover and preserves the player when expanded', async () => {
  const app = await mount(
    media({
      segments: [
        { startMs: 0, endMs: 1000, text: 'First entry' },
        { startMs: 1000, endMs: 2000, text: 'Second entry' },
      ],
    }),
  );
  try {
    const player = app.container.querySelector('video');
    const toggle = app.container.querySelector('[aria-label="Expand video"]');
    const active = () => app.container.querySelector('[aria-current="true"]');
    await app.event(player, 'loadedmetadata');
    assert.match(active().textContent, /First entry/);

    const panel = active().closest('[role="tabpanel"]');
    const next = active().closest('li').nextElementSibling;
    panel.getBoundingClientRect = () => ({ top: 0, bottom: 100 });
    Object.defineProperty(panel, 'clientHeight', { value: 100 });
    next.getBoundingClientRect = () => ({ top: 150, bottom: 200, height: 50 });
    const pointer = (type) =>
      act(() =>
        panel.dispatchEvent(
          new window.PointerEvent(type, {
            bubbles: true,
            pointerType: 'mouse',
          }),
        ),
      );
    await pointer('pointerover');
    player.currentTime = 1.25;
    await app.event(player, 'timeupdate');
    assert.match(active().textContent, /Second entry/);
    assert.equal(panel.scrollTop, 0);
    await pointer('pointerout');
    assert.equal(panel.scrollTop, 100);

    await openFrames(app);
    await app.event(toggle, 'click');
    assert.ok(app.container.querySelector('dialog[open]'));
    assert.equal(panel.hidden, false);
    assert.equal(panel.getAttribute('role'), 'region');
    assert.equal(app.container.querySelector('video'), player);
    assert.equal(player.currentTime, 1.25);

    await app.event(active(), 'click');
    assert.equal(player.currentTime, 1);

    await app.event(toggle, 'click');
    assert.equal(app.container.querySelector('dialog[open]'), null);
    assert.equal(panel.hidden, true);
    assert.equal(app.container.querySelector('video'), player);
    assert.equal(document.activeElement, toggle);
  } finally {
    await app.dispose();
  }
});
