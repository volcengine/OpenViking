import {
  assert,
  card,
  click,
  initHitlI18n,
  input,
  mountHitl,
  openManualTarget,
  settle,
  submit,
  test,
} from './console-hitl-delivery-fixture.mjs';

test('a failed send keeps the form through "previous", and the retry carries the new answer', async () => {
  await initHitlI18n('zh');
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
