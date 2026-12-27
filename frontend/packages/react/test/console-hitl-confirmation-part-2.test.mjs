import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { act } from 'react';
import { deferred, ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  card,
  click,
  initHitlI18n,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

beforeEach(() => initHitlI18n('en'));

const source = 'viking://resources/source';
const target = 'viking://resources/notes_wiki';
const skill = 'viking://agent/skills/llm-wiki';
const cards = [
  card('compile_target', 'Target', { suggested_value: target }),
  card('compile_name', 'Name', { suggested_value: 'notes' }),
  card('compile_skill', 'Skill', {
    candidates: [{ uri: skill, label: 'Wiki' }],
  }),
  card('compile_source', 'Source', { suggested_values: [source] }),
  card('compile_instruction', 'Instructions', {
    current_value: 'Keep citations.',
  }),
  card('compile_schedule', 'Schedule'),
];

test('a replacement form works during the old confirmation’s filesystem validation', async () => {
  const validation = deferred();
  const fetch = recordingFetch(async ({ uri }) => {
    await validation.promise;
    return ok({ uri, isDir: true });
  });
  const ordered = [cards[1], cards[0], ...cards.slice(2)];
  const view = await mountHitl(ordered, { fetch, locale: 'en-US' });
  try {
    await view.start();
    assert.ok(view.container.querySelector('dl'));
    const { requestKey } = view.props.interaction;
    await submit(view);
    assert.equal(fetch.countOf('/api/v1/fs/stat'), 3);
    let replacement;
    const createRequest = () => ({
      kind: 'custom',
      slots: {
        content: (context) => {
          replacement = context;
          return null;
        },
      },
    });
    await view.rerender({
      hitlOptions: { cards: { compile_name: { createRequest } } },
    });
    const replacementKey = view.props.interaction.requestKey;
    assert.notEqual(replacementKey, requestKey);
    assert.equal(view.container.querySelector('dl'), null);
    assert.equal(replacement.submitting, false);
    await act(async () => replacement.submit('notes'));
    assert.notEqual(view.props.interaction.requestKey, replacementKey);
    // The close control is icon-only, so its accessible name is the handle.
    const cancel = [...view.container.querySelectorAll('button')].find(
      (button) => button.getAttribute('aria-label') === 'Cancel',
    );
    await click(cancel);
    assert.equal(view.container.querySelector('form'), null);
    await act(async () => validation.resolve());
    await settle();
    assert.equal(view.requests.length, 1);
  } finally {
    validation.resolve();
    await view.unmount();
  }
});
