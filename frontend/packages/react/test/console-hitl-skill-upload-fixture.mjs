import assert from 'node:assert/strict';

import test, { beforeEach } from 'node:test';

import { act } from 'react';

import {
  initHitlI18n,
  card,
  click,
  input,
  mountHitl,
  settle,
} from './helpers/console-hitl.mjs';

import { notificationError, toastContent } from './helpers/feedback-dom.mjs';

beforeEach(() => initHitlI18n('en'));

const systemRoot = 'viking://system';

const systemSkill = `${systemRoot}/compile/example-skills/llm-wiki/SKILL.md`;

const relativePatterns = [
  '**/*[lL][lL][mM]-[wW][iI][kK][iI]/[sS][kK][iI][lL][lL].[mM][dD]*/SKILL.md',
  '**/*[lL][lL][mM]-[wW][iI][kK][iI]*/SKILL.md',
];

const skillSearchRoots = [
  systemRoot,
  'viking://~/skills',
  'viking://agent/skills',
];

export {
  act,
  assert,
  card,
  click,
  input,
  mountHitl,
  notificationError,
  relativePatterns,
  settle,
  skillSearchRoots,
  systemRoot,
  systemSkill,
  test,
  toastContent,
};
