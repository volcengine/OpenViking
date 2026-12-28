import assert from 'node:assert/strict';

import test from 'node:test';

import { act } from 'react';

import {
  initHitlI18n,
  card,
  click,
  mountHitl,
  input,
  openManualTarget,
  submit,
  settle,
} from './helpers/console-hitl.mjs';

import { deferred } from './helpers/module-dom.mjs';

export {
  act,
  assert,
  card,
  click,
  deferred,
  initHitlI18n,
  input,
  mountHitl,
  openManualTarget,
  settle,
  submit,
  test,
};
