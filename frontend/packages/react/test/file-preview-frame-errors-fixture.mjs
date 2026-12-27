import assert from 'node:assert/strict';

import test from 'node:test';

import { act, h, mount } from './helpers/monitoring-dom.mjs';

import { runtime as r } from './helpers/monitoring.mjs';

const frame = { id: 'frame-1', name: 'Frame 1', src: '/frame.jpg' };

const text = {
  previewImage: 'Enlarge image',
  closePreview: 'Close',
  previousImage: 'Previous image',
  nextImage: 'Next image',
  expandVideo: 'Expand video',
  videoTranscript: 'Transcript',
  videoFrames: () => 'Frames',
  videoNoTranscript: 'No transcript',
  loading: 'Loading',
  loadFailed: 'Load failed',
  retry: 'Retry',
};

const media = (details = {}) =>
  h(r.FilePreviewMedia, {
    source: { fileName: 'clip.webm', url: '/clip.webm' },
    kind: 'video',
    reports: false,
    text,
    videoDetails: { segments: [], frames: [frame], ...details },
  });

const frameImage = (app) =>
  app.container.querySelector('.ov-file-preview__video-frames img');

const retry = (app) =>
  [...app.container.querySelectorAll('button')].find(
    (node) => node.textContent === 'Retry',
  );

async function openFrames(app) {
  await app.event(app.container.querySelectorAll('[role="tab"]')[1], 'click');
}

export {
  act,
  assert,
  frame,
  frameImage,
  media,
  mount,
  openFrames,
  retry,
  test,
};
