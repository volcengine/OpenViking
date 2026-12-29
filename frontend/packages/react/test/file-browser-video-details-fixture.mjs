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

export {
  act,
  assert,
  button,
  click,
  deferred,
  delay,
  fixture,
  folder,
  frame,
  metadata,
  mount,
  ok,
  rootUri,
  settle,
  test,
  transcript,
  tree,
  videoFixture,
  videoUri,
};
