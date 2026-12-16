import assert from 'node:assert/strict';

import test from 'node:test';

import { act } from 'react';

import { ok, recordingFetch } from './helpers/module-dom.mjs';

import {
  card,
  changeHitlLanguage,
  initHitlI18n,
  mountHitl,
  input,
  submit,
  click,
  settle,
} from './helpers/console-hitl.mjs';

export {
  act,
  assert,
  card,
  changeHitlLanguage,
  click,
  initHitlI18n,
  input,
  mountHitl,
  ok,
  recordingFetch,
  settle,
  submit,
  test,
};
