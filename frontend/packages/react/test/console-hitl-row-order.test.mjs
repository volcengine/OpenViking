import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import { card, mountHitl, settle } from './helpers/console-hitl.mjs';

const target = 'viking://resources/notes_wiki';
const skill = 'viking://agent/skills/llm-wiki';

const fetch = () =>
  recordingFetch(({ uri }) => ok({ uri, isDir: true, access: 'write' }));

const mount = async (cards) => {
  const view = await mountHitl(cards, { fetch: fetch(), locale: 'en-US' });
  await view.start();
  return view;
};

const rowLabels = (view) =>
  [...view.container.querySelectorAll('dl > div > dt')].map(
    (node) => node.textContent,
  );

test('the confirmation summary follows the spec order, not the tool order', async () => {
  const view = await mount([
    card('compile_schedule', 'Schedule', {
      initial_value: { frequency: 'disabled' },
    }),
    card('compile_instruction', 'Instructions', { current_value: 'keep' }),
    card('compile_skill', 'Skill', {
      candidates: [{ uri: skill, label: 'Wiki' }],
    }),
    card('compile_target', 'Target', { suggested_value: target }),
    card('compile_source', 'Source', {
      suggested_values: ['viking://resources/source'],
    }),
    card('compile_name', 'Name', { suggested_value: 'notes' }),
  ]);
  try {
    await settle();
    assert.deepEqual(rowLabels(view), [
      'Task name',
      'Select the source directories to compile',
      'Output directory',
      'Compile skill',
      'Additional instructions',
      'Wiki update frequency and time?',
    ]);
  } finally {
    await view.unmount();
  }
});

test('the questions keep the tool order except the requirement and schedule pair', async () => {
  const view = await mount([
    card('compile_schedule', 'Schedule', {
      initial_value: { frequency: 'disabled' },
    }),
    card('compile_instruction', 'Instructions', { current_value: 'keep' }),
    card('compile_name', 'Name', { suggested_value: 'notes' }),
  ]);
  try {
    await settle();
    // The requirement is asked before the schedule even though the tool listed it second.
    assert.match(view.container.textContent, /Task name/);
    assert.doesNotMatch(view.container.textContent, /Instructions/);
  } finally {
    await view.unmount();
  }
});
