import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { act } from 'react';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import { toastContent } from './helpers/feedback-dom.mjs';
import {
  card,
  changeHitlLanguage,
  click,
  initHitlI18n,
  mountHitl,
  settle,
  submit,
  tool,
} from './helpers/console-hitl.mjs';

beforeEach(() =>
  initHitlI18n('en', {
    console_hitl_confirmation_title_wiki: 'Wiki review fixture',
  }),
);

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

for (const manual of [false, true]) {
  test(`closing ${manual ? 'manual clarification' : 'Wiki confirmation'} ends only the current interaction`, async () => {
    const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
    const view = await mountHitl(cards, {
      fetch,
      locale: 'en-US',
      answerEvents: async function* () {
        yield tool(cards, 'next-call');
      },
    });
    try {
      await view.start();
      if (manual) {
        await click(
          view.container.querySelector(
            '.ov-viking-bot__interaction-footer button[type=button]',
          ),
        );
      }
      const staleCancel = view.props.interaction.onCancel;
      await click(
        view.container.querySelector('.ov-viking-bot__interaction-close'),
      );
      assert.equal(view.props.interaction, undefined);
      assert.equal(view.container.querySelector('form'), null);
      assert.equal(view.requests.length, 1);
      assert.equal(Boolean(toastContent()), false);
      await act(async () => staleCancel());
      assert.equal(Boolean(toastContent()), false);
      await view.rerender();
      assert.equal(view.props.interaction, undefined);
      await view.rerender({ scope: 'next' });
      assert.equal(Boolean(toastContent()), false);
      await changeHitlLanguage('zh');
      await view.start();
      assert.ok(view.props.interaction);
      await act(async () => staleCancel());
      assert.ok(view.props.interaction);
      assert.equal(Boolean(toastContent()), false);
      await click(
        view.container.querySelector('.ov-viking-bot__interaction-close'),
      );
      assert.equal(view.props.interaction, undefined);
      assert.equal(Boolean(toastContent()), false);
    } finally {
      await view.unmount();
      assert.equal(Boolean(toastContent()), false);
    }
  });
}

test('complete Wiki answers are reviewed, validated and sent once in tool order', async () => {
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
  const view = await mountHitl(cards, { fetch, locale: 'en-US' });
  try {
    await view.start();
    assert.match(
      view.container.querySelector('h3').textContent,
      /Wiki review fixture/,
    );
    await changeHitlLanguage('zh');
    assert.match(
      view.container.querySelector('h3').textContent,
      /确认生成 Wiki/,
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
