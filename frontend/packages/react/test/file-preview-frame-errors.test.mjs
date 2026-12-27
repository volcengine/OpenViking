import {
  assert,
  frame,
  frameImage,
  media,
  mount,
  openFrames,
  retry,
  test,
} from './file-preview-frame-errors-fixture.mjs';

test('a failed thumbnail reports its source, prevents enlargement and can retry the same URL', async () => {
  const failures = [];
  let loads = 0;
  const app = await mount(
    media({
      onFrameError: (...args) => failures.push(args),
      onLoadFrames: () => loads++,
    }),
  );
  try {
    await openFrames(app);
    assert.equal(
      app.container.querySelector('.ov-file-preview__video-frame-name')
        .textContent,
      frame.name,
    );
    await app.event(frameImage(app), 'error');
    assert.deepEqual(failures, [[frame.id, frame.src]]);
    assert.equal(frameImage(app), null);
    assert.equal(
      app.container.querySelector('.ov-file-preview__video-frames button'),
      null,
    );
    assert.ok(app.container.textContent.includes('Load failed'));
    await app.event(retry(app), 'click');
    assert.equal(loads, 2);
    assert.equal(frameImage(app).getAttribute('src'), frame.src);
    await app.event(frameImage(app), 'load');
    assert.equal(retry(app), undefined);
  } finally {
    await app.dispose();
  }
});

test('a replacement source is not hidden by the previous source failure', async () => {
  const app = await mount(media());
  try {
    await openFrames(app);
    await app.event(frameImage(app), 'error');
    assert.ok(retry(app));
    await app.render(
      media({ frames: [{ ...frame, src: '/replacement.jpg' }] }),
    );
    assert.equal(frameImage(app).getAttribute('src'), '/replacement.jpg');
    assert.equal(retry(app), undefined);
  } finally {
    await app.dispose();
  }
});

test('an enlarged image failure closes the dialog and marks its thumbnail failed', async () => {
  const failures = [];
  const app = await mount(
    media({ onFrameError: (...args) => failures.push(args) }),
  );
  try {
    await openFrames(app);
    await app.event(
      app.container.querySelector('.ov-file-preview__video-frames button'),
      'click',
    );
    assert.ok(app.container.querySelector('dialog[open]'));
    await app.event(app.container.querySelector('dialog img'), 'error');
    assert.equal(app.container.querySelector('dialog[open]'), null);
    assert.equal(app.container.querySelector('dialog img'), null);
    assert.equal(frameImage(app), null);
    assert.ok(retry(app));
    assert.deepEqual(failures, [[frame.id, frame.src]]);
  } finally {
    await app.dispose();
  }
});
