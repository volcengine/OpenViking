import { notificationError } from './helpers/feedback-dom.mjs';

import assert from 'node:assert/strict';

import test from 'node:test';

import {
  fixture,
  tree,
  mount,
  target,
  openAction,
  workflow,
  act,
  ok,
  button,
  click,
} from './helpers/preview-native-dom.mjs';

const config = {
  to: target,
  from: ['viking://resources/source'],
  skill: 'viking://user/alice/skills/compile',
  instruction: 'initial',
  auto_update: true,
  update_schedule: { frequency: 'weekly', hour: 9, minute: 30, weekday: 2 },
};

export {
  act,
  assert,
  button,
  click,
  config,
  fixture,
  mount,
  notificationError,
  ok,
  openAction,
  target,
  test,
  tree,
  workflow,
};
