import assert from 'node:assert/strict';

import test from 'node:test';

import { act, button, click, settle } from './helpers/preview-native-dom.mjs';

import { deferred } from './helpers/module-dom.mjs';

import { setEditor, waitForEditor } from './helpers/preview-editor-dom.mjs';

import {
  documentBody,
  file,
  fixed,
  mountWikiFile,
  pending,
} from './helpers/wiki-conflict-editor-dom.mjs';

export {
  act,
  assert,
  button,
  click,
  deferred,
  documentBody,
  file,
  fixed,
  mountWikiFile,
  pending,
  setEditor,
  settle,
  test,
  waitForEditor,
};
