import {
  assert,
  blocked,
  card,
  checkDestination,
  childDirectoryUri,
  createCompileDirectory,
  formatAnswers,
  group,
  input,
  mountHitl,
  openManualTarget,
  settle,
  skill,
  source,
  submit,
  target,
  test,
  validateWikiConfirmation,
  wikiConfirmation,
} from './console-hitl-system-policy-fixture.mjs';

test('confirmation defaults and final serialization reject system data but retain system Skills', () => {
  const valid = group();
  const defaults = wikiConfirmation(valid, undefined);
  assert.ok(defaults);
  assert.deepEqual(
    JSON.parse(
      formatAnswers(
        valid,
        valid.cards.map((c) => defaults.answers[c.id]),
      ),
    ).answers.map((answer) => answer.value),
    [[source], target, skill],
  );
  for (const uri of blocked) {
    assert.equal(wikiConfirmation(group([source, uri]), undefined), undefined);
    assert.equal(wikiConfirmation(group([source], uri), undefined), undefined);
    for (const index of [0, 1]) {
      const answers = valid.cards.map((c) => defaults.answers[c.id]);
      answers[index] = {
        kind: 'text',
        value: index === 0 ? `${source}\n${uri}` : uri,
      };
      assert.throws(() => formatAnswers(valid, answers), /Invalid compile/);
    }
  }
});

test('filesystem canonical system sources and targets fail confirmation before delivery', async (t) => {
  const { getI18n } = await import(
    `${process.env.OV_UI_TEST_HOOKS}/ui-i18n.js`
  );
  t.after(() => getI18n().changeLanguage('zh'));
  await getI18n().changeLanguage('en');
  const defaults = wikiConfirmation(group(), undefined);
  for (const [checked, expected] of [
    [source, /Could not verify the source/],
    [target, /not writable/],
  ]) {
    const client = {
      request: async ({ query }) => ({
        uri: query.uri === checked ? blocked[3] : query.uri,
        isDir: query.uri !== skill,
      }),
    };
    await assert.rejects(
      validateWikiConfirmation(defaults, client, {
        signal: new AbortController().signal,
      }),
      expected,
    );
  }
});

test('encoded system targets cannot be validated or used as mkdir parents', async () => {
  let requests = 0;
  const client = {
    request: async () => {
      requests++;
      return { isDir: true };
    },
  };
  for (const uri of blocked) {
    assert.deepEqual(
      await checkDestination(
        client,
        uri,
        undefined,
        new AbortController().signal,
      ),
      { error: 'targetReadOnly' },
    );
    assert.equal(childDirectoryUri(uri, 'new'), undefined);
    assert.equal(await createCompileDirectory(client, `${uri}/new`), 'failed');
  }
  assert.equal(requests, 0);
  assert.equal(
    childDirectoryUri('viking://resources', '中文'),
    'viking://resources/中文',
  );
});

test('manual source and target validation blocks encoded system paths without opening a picker', async () => {
  for (const mode of ['source', 'target']) {
    const view = await mountHitl([card(`compile_${mode}`, 'Directory')], {
      locale: 'en-US',
    });
    try {
      await view.start();
      if (mode === 'target') await openManualTarget(view);
      const control = () =>
        view.container.querySelector(
          mode === 'source'
            ? 'textarea[name=answer]'
            : 'input[name=custom-answer]',
        );
      for (const uri of blocked) {
        await input(control(), uri);
        await submit(view);
        await settle();
        assert.equal(view.requests.length, 1);
        assert.ok(view.container.querySelector('[role=alert]'));
      }
      await input(control(), mode === 'source' ? source : target);
      await submit(view);
      await settle();
      assert.equal(view.requests.length, 2);
      assert.deepEqual(
        JSON.parse(view.requests[1].text).answers[0].value,
        mode === 'source' ? [source] : target,
      );
    } finally {
      await view.unmount();
    }
  }
});
