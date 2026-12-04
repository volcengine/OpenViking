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

test('local clarification steps preserve the message history until transport changes it', async () => {
  const view = await mountHitl([
    card('compile_name', 'Name'),
    card('compile_schedule', 'Schedule', {
      initial_value: { frequency: 'disabled' },
    }),
  ]);
  try {
    await view.start();
    const history = view.props.messages;
    await input(view.container.querySelector('[name=answer]'), 'Draft');
    await submit(view);
    assert.equal(view.props.messages, history);
    await view.rerender();
    assert.equal(view.props.messages, history);
    await submit(view);
    assert.notEqual(view.props.messages, history);
    assert.ok(view.props.messages.some((message) => message.answerSummary));
  } finally {
    await view.unmount();
  }
});

test('HITL closes when the bot resumes and stays closed if that reply later fails', async () => {
  const start = deferred();
  const end = deferred();
  const view = await mountHitl([card('compile_name', 'Name')], {
    async *answerEvents() {
      await start.promise;
      yield { type: 'reasoning', text: 'Checking the answer', delta: true };
      await end.promise;
      throw new Error('Stream lost after delivery');
    },
  });
  try {
    await view.start();
    await input(view.container.querySelector('[name=answer]'), 'Draft');
    await submit(view);
    assert.equal(view.requests.length, 2);
    assert.ok(view.container.querySelector('form'));

    await act(async () => start.resolve());
    await settle();
    assert.equal(view.props.interaction, undefined);
    assert.equal(view.container.querySelector('form'), null);
    assert.ok(
      view.props.streaming.parts.some((part) => part.type === 'reasoning'),
    );

    await act(async () => end.resolve());
    await settle();
    assert.equal(view.props.interaction, undefined);
    assert.equal(view.container.querySelector('form'), null);
    assert.equal(
      view.props.messages.at(-1).parts[0].text,
      'Stream lost after delivery',
    );
  } finally {
    start.resolve();
    end.resolve();
    await view.unmount();
  }
});

test('cancel closes the group without sending; disabled and host-owned conversations stay inert', async () => {
  for (const disabled of [false, true]) {
    const view = await mountHitl([card('compile_name', 'Name')], {
      hitl: disabled ? false : undefined,
    });
    try {
      await view.start();
      if (disabled) assert.equal(view.props.interaction, undefined);
      else await act(async () => view.props.interaction.onCancel());
      assert.equal(view.props.interaction, undefined);
      assert.equal(view.requests.length, 1);
      await view.rerender({ controlled: true });
      assert.deepEqual(view.props.messages, []);
    } finally {
      await view.unmount();
    }
  }
});

test('the close icon cancels the card and no footer cancel button is rendered', async () => {
  const view = await mountHitl([card('compile_name', 'Name')]);
  try {
    await view.start();
    const footer = view.container.querySelector(
      '.ov-viking-bot__interaction-footer',
    );
    // A single card is the last step, so the footer holds only the submit button.
    assert.deepEqual(
      [...footer.querySelectorAll('button')].map((node) => node.textContent),
      ['提交'],
    );
    const close = view.container.querySelector(
      '.ov-viking-bot__interaction-close',
    );
    assert.equal(close.getAttribute('aria-label'), '取消');
    await click(close);
    assert.equal(view.props.interaction, undefined);
    assert.equal(view.container.querySelector('form'), null);
    assert.equal(view.requests.length, 1);
  } finally {
    await view.unmount();
  }
});

test('previous returns to the last answered card and keeps its answer editable', async () => {
  const view = await mountHitl([
    card('compile_name', 'Name'),
    card('compile_target', 'Target', {
      suggested_value: 'viking://resources/notes_wiki',
    }),
  ]);
  try {
    await view.start();
    assert.equal(
      view.container.querySelector('.ov-viking-bot__interaction-footer')
        .textContent,
      '下一步',
    );
    await input(view.container.querySelector('[name=answer]'), 'notes');
    await submit(view);
    assert.equal(view.requests.length, 1);
    assert.match(
      view.container.querySelector('.ov-viking-bot__interaction-progress')
        .textContent,
      /2\s*\/\s*2/,
    );
    const previous = [...view.container.querySelectorAll('button')].find(
      (node) => node.textContent === '上一步',
    );
    await click(previous);
    assert.equal(view.container.querySelector('[name=answer]').value, 'notes');
    assert.match(
      view.container.querySelector('.ov-viking-bot__interaction-progress')
        .textContent,
      /1\s*\/\s*2/,
    );
    assert.equal(view.requests.length, 1);
    // Advancing again only returns to the second card; nothing is sent until it is answered.
    await submit(view);
    assert.match(
      view.container.querySelector('.ov-viking-bot__interaction-progress')
        .textContent,
      /2\s*\/\s*2/,
    );
    assert.equal(view.requests.length, 1);
    await submit(view);
    assert.equal(view.requests.length, 2);
    assert.deepEqual(
      JSON.parse(view.requests[1].text).answers.map(({ value }) => value),
      ['notes', 'viking://resources/notes_wiki'],
    );
  } finally {
    await view.unmount();
  }
});

test('a failed send keeps the form through "previous", and the retry carries the new answer', async () => {
  let attempts = 0;
  const view = await mountHitl(
    [
      card('compile_name', 'Name'),
      card('compile_skill', 'Skill', {
        candidates: [
          { uri: 'viking://system/skills/llm-wiki', label: 'Wiki' },
          { uri: 'viking://system/skills/report', label: 'Report' },
        ],
      }),
    ],
    {
      // The first send fails before any stream event; the retry goes through.
      async *answerEvents() {
        attempts += 1;
        if (attempts === 1) throw new Error('Send failed');
        yield* [];
      },
    },
  );
  try {
    await view.start();
    // Answer both cards so the group is actually submitted.
    await input(view.container.querySelector('[name=answer]'), 'notes');
    await submit(view);
    await settle();
    const radio = view.container.querySelector('input[type=radio]');
    await click(radio);
    await submit(view);
    await settle();
    assert.equal(attempts, 1, 'the send must have been attempted and failed');

    // The form is still open, so the user can correct it.
    const previous = [...view.container.querySelectorAll('button')].find(
      (node) => node.textContent === '上一步',
    );
    assert.ok(previous, 'the failed group must survive the send failure');
    await click(previous);
    await settle();
    assert.equal(view.container.querySelector('[name=answer]').value, 'notes');

    // Change the name and submit again; the skill card is asked again after it.
    await input(view.container.querySelector('[name=answer]'), 'renamed');
    await submit(view);
    await settle();
    await click(view.container.querySelector('input[type=radio]'));
    await submit(view);
    await settle();
    assert.equal(attempts, 2, 'the retry must reach the service');
    assert.match(view.requests.at(-1).text, /renamed/);
  } finally {
    await view.unmount();
  }
});

test('retrying a failed group replaces removed source directories before target validation', async () => {
  await initHitlI18n('en');
  let attempts = 0;
  const view = await mountHitl(
    [card('compile_source', 'Source'), card('compile_target', 'Target')],
    {
      locale: 'en-US',
      async *answerEvents() {
        attempts += 1;
        if (attempts === 1) throw new Error('Send failed');
        yield* [];
      },
    },
  );
  try {
    await view.start();
    await input(
      view.container.querySelector('textarea[name=answer]'),
      'viking://resources/docs',
    );
    await submit(view);
    await openManualTarget(view);
    await input(
      view.container.querySelector('input[name=custom-answer]'),
      'viking://resources/output',
    );
    await submit(view);
    await settle();
    assert.equal(attempts, 1);

    await click(
      [...view.container.querySelectorAll('button')].find(
        (node) => node.textContent === 'Previous',
      ),
    );
    await input(
      view.container.querySelector('textarea[name=answer]'),
      'viking://resources/other',
    );
    await submit(view);
    await openManualTarget(view);
    await input(
      view.container.querySelector('input[name=custom-answer]'),
      'viking://resources/docs',
    );
    await submit(view);
    await settle();
    assert.equal(attempts, 2);
    assert.deepEqual(
      JSON.parse(view.requests.at(-1).text).answers.map(({ value }) => value),
      [['viking://resources/other'], 'viking://resources/docs'],
    );
  } finally {
    await view.unmount();
  }
});
