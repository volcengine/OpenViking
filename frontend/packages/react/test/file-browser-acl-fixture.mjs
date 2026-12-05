import { notificationError } from './helpers/feedback-dom.mjs';

import assert from 'node:assert/strict';

import test, { beforeEach } from 'node:test';

import { getI18n, initI18n } from '@openviking/react/i18n';

import {
  act,
  button,
  click,
  fixture,
  initial,
  level,
  mount,
  ok,
  open,
  settle,
  tree,
  URI,
  writes,
  failure,
} from './helpers/acl-dom.mjs';

beforeEach(() => initI18n('en'));

export {
  URI,
  act,
  assert,
  button,
  click,
  failure,
  fixture,
  getI18n,
  initial,
  level,
  mount,
  notificationError,
  ok,
  open,
  settle,
  test,
  tree,
  writes,
};
