import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  act,
  button,
  click,
  fixture,
  mount,
  ok,
  rootUri,
  settle,
  tree,
} from './helpers/preview-native-dom.mjs';
import { deferred } from './helpers/module-dom.mjs';

const folder = `${rootUri}/clip`;
const videoUri = `${folder}/clip.webm`;
const metadata = `${folder}/segment_info.json`;
const frame = `${folder}/frame-1.jpg`;
const transcript = JSON.stringify({
  frame_count: 1,
  audio_segments: [
    { content: 'Second line', start_time: 1000, end_time: 2000 },
    { content: 'Opening line', start_time: 0, end_time: 1000 },
  ],
});

function videoFixture(
  readMetadata,
  listArtifacts = () => ok([videoUri, metadata, frame].map((uri) => ({ uri }))),
) {
  return fixture(videoUri, false, (call) => {
    if (call.path.endsWith('/fs/ls') && call.uri === folder) {
      return listArtifacts(call);
    }
    if (call.path.endsWith('/content/read') && call.uri === metadata) {
      return readMetadata(call);
    }
    if (call.path.endsWith('/content/download') && call.uri === frame) {
      return new Promise(() => {});
    }
  });
}

test('processed video shows playback before metadata, seeks by transcript, and requests frames on demand', async () => {
  const pending = deferred();
  const artifacts = deferred();
  const fetch = videoFixture(
    () => pending.promise,
    () => artifacts.promise,
  );
  const view = await mount(tree(fetch, videoUri, {}, { userId: 'alice' }));
  try {
    assert.ok(
      fetch.calls.find(
        (call) =>
          call.uri === videoUri && call.path.endsWith('/content/download'),
      ),
    );
    assert.equal(view.container.querySelector('video'), null);
    artifacts.resolve(
      await ok([videoUri, metadata, frame].map((uri) => ({ uri }))),
    );
    await settle();
    const video = view.container.querySelector('video');
    assert.ok(video);
    await act(async () => video.dispatchEvent(new window.Event('loadeddata')));
    assert.ok(button('Transcript', view.container));
    assert.equal(
      fetch.calls.some((call) => call.uri === frame),
      false,
    );
    await click(button('Extracted frames (1)', view.container));
    assert.ok(fetch.calls.find((call) => call.uri === frame));
    pending.resolve(await ok(transcript));
    await settle();
    assert.equal(view.container.querySelector('video'), video);
    await click(button('Transcript', view.container));

    const entries = [
      ...view.container.querySelectorAll(
        '.ov-file-preview__video-transcript button',
      ),
    ];
    assert.equal(entries.length, 2);
    assert.match(entries[0].textContent, /Opening line/);
    await click(entries[1]);
    assert.equal(video.currentTime, 1);

    await click(button('Extracted frames (1)', view.container));
    const download = fetch.calls.find((call) => call.uri === frame);
    assert.equal(download?.path, '/api/v1/content/download');
    assert.equal(
      new Headers(download.init.headers).get('X-OpenViking-User'),
      'alice',
    );
    assert.equal(download.init.signal.aborted, false);
    await view.render(tree(fetch, `${rootUri}/another.md`));
    assert.equal(download.init.signal.aborted, true);
    assert.equal(button('Transcript', view.container), undefined);
  } finally {
    await view.unmount();
  }
});

for (const [name, readMetadata] of [
  [
    'a failed metadata request',
    () =>
      Promise.resolve(new Response('Metadata unavailable', { status: 503 })),
  ],
  ['malformed metadata', () => ok('{')],
  ['metadata without audio segments', () => ok('{}')],
]) {
  test(`readable frames remain available after ${name}`, async () => {
    const fetch = videoFixture(readMetadata);
    const view = await mount(tree(fetch, videoUri));
    try {
      assert.ok(view.container.querySelector('video'));
      assert.equal(
        fetch.calls.some((call) => call.uri === frame),
        false,
      );
      await click(button('Extracted frames (1)', view.container));
      assert.equal(
        fetch.calls.find((call) => call.uri === frame)?.path,
        '/api/v1/content/download',
      );
    } finally {
      await view.unmount();
    }
  });
}

test('late transcript results cannot restore a replaced video preview', async () => {
  const pending = deferred();
  const fetch = videoFixture(() => pending.promise);
  const view = await mount(tree(fetch, videoUri));
  try {
    await click(button('Extracted frames (1)', view.container));
    const download = fetch.calls.find((call) => call.uri === frame);
    const read = fetch.calls.find((call) => call.uri === metadata);
    await view.render(tree(fetch, `${rootUri}/another.md`));
    assert.equal(download.init.signal.aborted, true);
    assert.equal(read.init.signal.aborted, true);
    pending.resolve(await ok(transcript));
    await settle();
    assert.equal(view.container.querySelector('video'), null);
    assert.equal(button('Transcript', view.container), undefined);
  } finally {
    await view.unmount();
  }
});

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
