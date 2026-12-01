import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { deferred, ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  card,
  click,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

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

test('complete Wiki answers are reviewed, validated and sent once in tool order', async () => {
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
  const view = await mountHitl(cards, { fetch, locale: 'en-US' });
  try {
    await view.start();
    assert.match(
      view.container.querySelector('h3').textContent,
      /Review the suggested configuration/,
    );
    assert.match(
      view.container.querySelector('dl').textContent,
      /Keep citations./,
    );
    assert.equal(fetch.countOf('/api/v1/fs/stat'), 0);
    assert.equal(view.requests.length, 1);
    await submit(view);
    await settle();
    assert.deepEqual(
      fetch.calls
        .filter(({ path }) => path.endsWith('/fs/stat'))
        .map(({ uri }) => uri)
        .sort(),
      [source, target, skill].sort(),
    );
    assert.equal(view.requests.length, 2);
    assert.deepEqual(
      JSON.parse(view.requests[1].text).answers.map(({ value }) => value),
      [
        target,
        'notes',
        skill,
        [source],
        'Keep citations.',
        { frequency: 'disabled' },
      ],
    );
  } finally {
    await view.unmount();
  }
});

test('failed Wiki review validation preserves the configuration for retry or edit', async () => {
  let readOnly = true;
  const fetch = recordingFetch(({ uri }) =>
    ok({
      uri,
      isDir: true,
      access: uri === target && readOnly ? 'read' : 'manage',
    }),
  );
  const view = await mountHitl(cards, { fetch, locale: 'en-US' });
  try {
    await view.start();
    await submit(view);
    await settle();
    assert.equal(view.requests.length, 1);
    assert.match(
      view.container.querySelector('dl').textContent,
      /Keep citations./,
    );
    assert.match(document.body.textContent, /This directory is not writable/);
    readOnly = false;
    await settle();
    const edit = [...view.container.querySelectorAll('button')].find(
      (node) => node.textContent === 'Customize',
    );
    await click(edit);
    assert.equal(view.container.querySelector('dl') === null, true);
    assert.equal(view.container.querySelector('[name=answer]').value, 'notes');
    assert.equal(
      view.container.querySelector('button[type=submit]').textContent,
      'Next',
    );
    assert.equal(view.requests.length, 1);
  } finally {
    await view.unmount();
  }
});

test('unconfirmed source references require clarification when the tool supplies no directories', async () => {
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: uri === source }));
  const references = [
    { uri: source, name: 'Source', type: 'directory' },
    { uri: `${source}/notes.md`, name: 'Notes', type: 'file' },
  ];
  for (const supplied of [undefined, []]) {
    const group = cards.map((item) =>
      item.card_type === 'compile_source'
        ? card('compile_source', 'Source', { suggested_values: supplied })
        : item,
    );
    const view = await mountHitl(group, { fetch, locale: 'en-US' });
    try {
      await view.start(references);
      assert.equal(view.container.querySelector('dl'), null);
      assert.equal(view.requests.length, 1);
    } finally {
      await view.unmount();
    }
  }
});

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
      render: (context) => {
        replacement = context;
        return null;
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

test('without a suggested type, the selected or inferred Wiki output keeps the tool’s directory', async () => {
  const suggested = 'viking://resources/team_report';
  for (const askOutput of [false, true]) {
    const choices = askOutput
      ? [
          card('compile_output_type', 'Output', {
            options: [{ value: 'wiki', label: 'Wiki' }],
          }),
        ]
      : [];
    const view = await mountHitl([
      card('compile_name', 'Name', { suggested_value: 'notes' }),
      ...choices,
      card('compile_target', 'Target', { suggested_value: suggested }),
      card('compile_skill', 'Skill', {
        candidates: [{ uri: skill, label: 'Wiki' }],
      }),
    ]);
    try {
      await view.start();
      await submit(view);
      if (askOutput) {
        await click(view.container.querySelector('input[value="wiki"]'));
        await submit(view);
      }
      assert.equal(view.props.interaction.request.initialValue, suggested);
    } finally {
      await view.unmount();
    }
  }
});
