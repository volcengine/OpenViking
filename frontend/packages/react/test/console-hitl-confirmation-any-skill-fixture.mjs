import assert from 'node:assert/strict';

import test, { beforeEach } from 'node:test';

import { ok, recordingFetch } from './helpers/module-dom.mjs';

import {
  card,
  initHitlI18n,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

beforeEach(() =>
  initHitlI18n('en', {
    console_hitl_confirmation_title_wiki: 'Wiki review fixture',
  }),
);

// The same complete set of suggestions as the llm-wiki case, with another skill.
const source = 'viking://resources/source';

const target = 'viking://resources/notes_wiki';

const cards = [
  card('compile_target', 'Target', { suggested_value: target }),
  card('compile_name', 'Name', { suggested_value: 'notes' }),
  card('compile_skill', 'Skill', {
    candidates: [{ uri: 'viking://agent/skills/llm-wiki', label: 'Wiki' }],
  }),
  card('compile_source', 'Source', { suggested_values: [source] }),
  card('compile_instruction', 'Instructions', {
    current_value: 'Keep citations.',
  }),
  card('compile_schedule', 'Schedule'),
];

export {
  assert,
  card,
  cards,
  mountHitl,
  ok,
  recordingFetch,
  settle,
  submit,
  test,
};
