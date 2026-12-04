import {
  assert,
  card,
  cards,
  mountHitl,
  ok,
  recordingFetch,
  settle,
  submit,
  test,
} from './console-hitl-confirmation-any-skill-fixture.mjs';

test('any suggested skill can be confirmed in one step, not only llm-wiki', async () => {
  // A skill directory, as the llm-wiki case uses; the mock reports every location as a directory.
  const other = 'viking://agent/skills/knowledge-distillation';
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
  const view = await mountHitl(
    cards.map((item) =>
      item.card_type === 'compile_skill'
        ? card('compile_skill', 'Skill', {
            candidates: [{ uri: other, label: 'Knowledge Distillation' }],
          })
        : item,
    ),
    { fetch, locale: 'en-US' },
  );
  try {
    await view.start();
    assert.match(
      view.container.querySelector('h3').textContent,
      /Review the suggested configuration/,
    );
    assert.match(view.container.querySelector('dl').textContent, /Knowledge/);
    await submit(view);
    await settle();
    assert.equal(view.requests.length, 2);
    assert.equal(JSON.parse(view.requests[1].text).answers[2].value, other);
  } finally {
    await view.unmount();
  }
});

test('a suggested output type is confirmed in one step, while an unsuggested one is still asked', async () => {
  const outputType = (suggested) =>
    card('compile_output_type', 'Output', {
      options: [
        { value: 'wiki', label: 'Wiki' },
        { value: 'report', label: 'Report' },
      ],
      ...(suggested ? { suggested_value: suggested } : {}),
    });
  // The output type is an extra card in the group; the four required cards stay.
  const withType = (suggested) => [...cards, outputType(suggested)];
  // Suggested: every card has a default, so the review card appears.
  const suggested = await mountHitl(withType('wiki'), {
    fetch: async () => Response.json({ status: 'ok', result: [] }),
    locale: 'en-US',
  });
  try {
    await suggested.start();
    assert.match(
      suggested.container.querySelector('h3').textContent,
      /Review the suggested configuration/,
    );
    assert.match(suggested.container.querySelector('dl').textContent, /Wiki/);
  } finally {
    await suggested.unmount();
  }
  // Not suggested: the output type has no default, so the user is asked card by card.
  const unsuggested = await mountHitl(withType(undefined));
  try {
    await unsuggested.start();
    assert.equal(unsuggested.container.querySelector('dl'), null);
    assert.equal(
      unsuggested.container.querySelector('[aria-current=step]').textContent,
      '1/7',
    );
  } finally {
    await unsuggested.unmount();
  }
});

test('a group without a source card is confirmed in one step', async () => {
  // The tool omits the source card when the user already picked the directories,
  // as happens when a directory is referenced from the file tree.
  const withoutSource = cards.filter(
    (item) => item.card_type !== 'compile_source',
  );
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
  const view = await mountHitl(withoutSource, { fetch, locale: 'en-US' });
  try {
    await view.start();
    assert.match(
      view.container.querySelector('h3').textContent,
      /Review the suggested configuration/,
    );
    assert.equal(
      view.container.querySelector('dl').textContent.includes('Source'),
      false,
    );
    await submit(view);
    await settle();
    assert.equal(view.requests.length, 2);
    assert.deepEqual(
      JSON.parse(view.requests[1].text).answers.map(
        ({ card_type }) => card_type,
      ),
      withoutSource.map(({ card_type }) => card_type),
    );
  } finally {
    await view.unmount();
  }
});

test('the number of cards sets no bar: one card with a default is confirmed in one step', async () => {
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
  const view = await mountHitl(
    [
      card('compile_instruction', 'Instructions', {
        current_value: 'Keep citations.',
      }),
    ],
    { fetch, locale: 'en-US' },
  );
  try {
    await view.start();
    assert.match(
      view.container.querySelector('h3').textContent,
      /Review the suggested configuration/,
    );
    await submit(view);
    await settle();
    assert.equal(view.requests.length, 2);
    assert.deepEqual(
      JSON.parse(view.requests[1].text).answers.map(({ value }) => value),
      ['Keep citations.'],
    );
  } finally {
    await view.unmount();
  }
});

test('a group without a destination card is confirmed without checking a destination', async () => {
  const fetch = recordingFetch(({ uri }) => ok({ uri, isDir: true }));
  const view = await mountHitl(
    cards.filter((item) => item.card_type !== 'compile_target'),
    { fetch, locale: 'en-US' },
  );
  try {
    await view.start();
    assert.match(
      view.container.querySelector('h3').textContent,
      /Review the suggested configuration/,
    );
    await submit(view);
    await settle();
    assert.equal(view.requests.length, 2);
    // No destination was offered, so none was looked up.
    assert.equal(
      fetch.calls.filter(({ path }) => /destinations|target/.test(path)).length,
      0,
    );
  } finally {
    await view.unmount();
  }
});
