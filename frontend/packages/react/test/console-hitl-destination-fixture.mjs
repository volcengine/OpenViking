import assert from 'node:assert/strict';

import test, { beforeEach } from 'node:test';

import { ok, recordingFetch } from './helpers/module-dom.mjs';

import {
  initHitlI18n,
  card,
  click,
  input,
  mountHitl,
  customizeHitl,
  openManualTarget,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

beforeEach(() => initHitlI18n('en'));

export {
  assert,
  card,
  click,
  customizeHitl,
  input,
  mountHitl,
  ok,
  openManualTarget,
  recordingFetch,
  settle,
  submit,
  test,
};
