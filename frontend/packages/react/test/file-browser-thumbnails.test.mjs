import { exposureObserver } from './helpers/exposure-observer.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react/modules/file-browser';
import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';

test('grid loads visible media only and shares a segment poster', async () => {
  const root = 'viking://resources',
    folder = root + '/segment';
  const downloads = [];
  const fetch = recordingFetch(({ path, uri }) => {
    if (path.endsWith('/fs/ls'))
      return ok(
        uri === root
          ? [{ uri: folder, isDir: true }]
          : [
              ['segment_info.json', 90],
              ['frame_001.jpg', 512],
              ['clip.mp4', 90000000],
              ['voice.wav', 120],
              ['large.jpg', 9000000],
              ['private.png', 10, 'denied'],
              ['unknown.png'],
            ].map(([name, size, access]) => ({
              uri: folder + '/' + name,
              size,
              access,
              isDir: false,
            })),
      );
    if (path.endsWith('/fs/stat')) return ok({ uri, isDir: true });
    if (path.endsWith('/content/download')) {
      downloads.push(uri);
      return uri.endsWith('.wav')
        ? new Response(new Uint8Array(100), {
            headers: { 'Content-Type': 'audio/wav' },
          })
        : new Response('', { status: 404 });
    }
    return ok('');
  });
  const view = await mount(
    h(
      OpenVikingProvider,
      { fetch, baseUrl: 'https://ov.test' },
      h(FileBrowser, {
        rootUri: root,
        uri: folder,
        slots: { dashboard: null },
      }),
    ),
  );
  const observer = exposureObserver();
  const original = globalThis.OfflineAudioContext;
  globalThis.OfflineAudioContext = class {
    async decodeAudioData() {
      return {
        duration: 65,
        getChannelData: () => new Float32Array(400).fill(0.5),
      };
    }
  };
  const el = (s) => view.container.querySelector(s);
  try {
    await settle();
    await act(async () =>
      el('.ov-directory__bar [aria-pressed=false]').click(),
    );
    await settle();
    assert.deepEqual(downloads, []);
    await act(async () => observer.expose());
    await settle();
    assert.deepEqual(downloads.sort(), [
      folder + '/frame_001.jpg',
      folder + '/voice.wav',
    ]);
    assert.ok(el('.ov-directory__tiles [title="clip.mp4"] svg'));
    assert.ok(el('.ov-directory__wave'));
    assert.equal(el('.ov-directory__duration').textContent, '1:05');
  } finally {
    observer.restore();
    if (original) globalThis.OfflineAudioContext = original;
    else delete globalThis.OfflineAudioContext;
    await view.unmount();
  }
});
