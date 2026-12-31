import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h, useState } from 'react';

import { mount, ok, recordingFetch, settle } from './helpers/module-dom.mjs';

import {
  card,
  input,
  mountHitl,
  openManualTarget,
  submit,
} from './helpers/console-hitl.mjs';

const {
  SourceField,
  TargetField,
  entries,
  presentCard,
  withEarlierAnswer,
  formatAnswers,
  wikiConfirmation,
  validateWikiConfirmation,
  sourceSuggestions,
  checkDestination,
  parseCompileUri,
  parseSourceUris,
  compileTargetError,
  isSystemUri,
  childDirectoryUri,
  createCompileDirectory,
  createOvClient,
} = await import(`${process.env.OV_UI_TEST_HOOKS}/console-overlays.js`);

const { readGroup } = await import(
  `${process.env.OV_UI_TEST_HOOKS}/console-hitl-protocol.js`
);

const source = 'viking://resources/source';

const target = 'viking://resources/output';

const skill = 'viking://system/skills/wiki/SKILL.md';

const blocked = [
  'viking://system',
  'viking://system/private',
  'viking://SYSTEM/private/',
  'viking://%73ystem/private',
  'viking://%73%79%73%74%65%6d/private',
  'viking://%53%59%53%54%45%4D/private',
];

const group = (sourceUris = [source], destination = target) =>
  readGroup(
    {
      schema_version: '1.0',
      cards: [
        card('compile_source', 'Sources', { suggested_values: sourceUris }),
        card('compile_target', 'Target', { suggested_value: destination }),
        card('compile_skill', 'Skill', {
          candidates: [{ uri: skill, label: 'Wiki' }],
        }),
      ],
    },
    'call',
  );

export {
  SourceField,
  TargetField,
  act,
  assert,
  blocked,
  card,
  checkDestination,
  childDirectoryUri,
  compileTargetError,
  createCompileDirectory,
  createOvClient,
  entries,
  formatAnswers,
  group,
  h,
  input,
  isSystemUri,
  mount,
  mountHitl,
  ok,
  openManualTarget,
  parseCompileUri,
  parseSourceUris,
  presentCard,
  recordingFetch,
  settle,
  skill,
  source,
  sourceSuggestions,
  submit,
  target,
  test,
  useState,
  validateWikiConfirmation,
  wikiConfirmation,
  withEarlierAnswer,
};
