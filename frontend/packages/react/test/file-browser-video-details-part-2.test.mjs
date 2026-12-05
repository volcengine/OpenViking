import {
  act,
  assert,
  button,
  deferred,
  delay,
  fixture,
  folder,
  frame,
  metadata,
  mount,
  ok,
  settle,
  test,
  transcript,
  tree,
  videoFixture,
  videoUri,
} from './file-browser-video-details-fixture.mjs';

test('a plain video does not request a transcript or display artifact tabs', async () => {
  const fetch = fixture(videoUri, false);
  const view = await mount(tree(fetch, videoUri));
  try {
    assert.ok(view.container.querySelector('video'));
    assert.equal(button('Transcript', view.container), undefined);
    assert.equal(
      fetch.calls.some((call) => call.uri === metadata),
      false,
    );
  } finally {
    await view.unmount();
  }
});

test('a failed artifact lookup still opens the video with native controls', async () => {
  const fetch = videoFixture(
    () => ok(transcript),
    () =>
      Promise.resolve(new Response('Artifacts unavailable', { status: 503 })),
  );
  const view = await mount(tree(fetch, videoUri));
  try {
    const video = view.container.querySelector('video');
    assert.ok(video?.controls);
    assert.equal(video.getAttribute('controlslist'), 'nodownload');
    assert.equal(button('Transcript', view.container), undefined);
    assert.ok(!fetch.calls.some((call) => call.uri === metadata));
  } finally {
    await view.unmount();
  }
});

test('a hanging artifact page falls back to native playback and ignores late results', async () => {
  const pending = deferred();
  const fetch = videoFixture(
    () => ok(transcript),
    (call) =>
      call.query.offset === '0'
        ? ok([{ uri: videoUri }, { uri: metadata }], true)
        : pending.promise,
  );
  const view = await mount(tree(fetch, videoUri));
  try {
    const page = fetch.calls.find(
      (call) =>
        call.path.endsWith('/fs/ls') &&
        call.uri === folder &&
        call.query.offset === '2',
    );
    assert.ok(page);
    assert.equal(view.container.querySelector('video'), null);

    await act(async () => delay(1_600));
    const video = view.container.querySelector('video');
    assert.ok(video?.controls);
    assert.equal(video.getAttribute('controlslist'), 'nodownload');
    assert.equal(page.init.signal.aborted, true);

    pending.resolve(await ok([{ uri: frame }]));
    await settle();
    assert.equal(view.container.querySelector('video'), video);
    assert.equal(button('Transcript', view.container), undefined);
    assert.ok(!fetch.calls.some((call) => call.uri === metadata));
  } finally {
    await view.unmount();
  }
});
