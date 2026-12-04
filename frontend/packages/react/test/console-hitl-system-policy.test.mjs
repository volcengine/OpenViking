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

test('system identity decodes only the namespace and preserves valid URI spelling', () => {
  for (const uri of blocked) {
    assert.equal(isSystemUri(` ${uri} `), true);
    assert.equal(parseCompileUri(uri), uri.replace(/\/$/, ''));
    assert.equal(parseSourceUris(`${source}\n${uri}`), undefined);
    assert.equal(compileTargetError(uri), 'targetReadOnly');
    assert.deepEqual(
      entries(`${source}\n${uri}`, 'source').map((e) => e.uri),
      [source],
    );
  }
  for (const uri of [
    'viking://systematic/data',
    'viking://system-backup/data',
    'viking://resources/system/data',
    'viking://resources/%73ystem/data',
    'viking://%2573ystem/data',
    'viking://resources/%E4%B8%AD%E6%96%87%252F',
  ]) {
    assert.equal(isSystemUri(uri), false);
    assert.deepEqual(parseSourceUris(uri), [uri]);
    assert.equal(compileTargetError(uri), undefined);
  }
  for (const uri of [
    'viking://%73ystem%2Fprivate',
    'viking://resources/%2Fsystem',
    'viking://%ZZ/private',
  ]) {
    assert.equal(parseCompileUri(uri), undefined);
    assert.equal(parseSourceUris(uri), undefined);
  }
});

test('initial and previous-step values discard system sources and targets', () => {
  for (const uri of blocked) {
    for (const restored of [false, true]) {
      for (const [cardType, value, expected] of [
        ['compile_source', `${source}\n${uri}`, source],
        ['compile_source', uri, ''],
        ['compile_target', uri, target],
      ]) {
        const original = {
          id: cardType,
          cardType,
          title: 'Directory',
          payload: {},
          request: { kind: 'text', question: 'Directory', initialValue: value },
        };
        const current = restored
          ? withEarlierAnswer(original, {
              id: cardType,
              answer: { kind: 'text', value },
            })
          : original;
        const presented = presentCard(
          current,
          'en-US',
          {},
          [uri, target],
          [],
          [],
          { kept: restored },
        );
        assert.equal(presented.request.initialValue, expected);
        if (cardType === 'compile_target') {
          assert.equal(
            presentCard(current, 'en-US', {}, [uri], [], [], { kept: restored })
              .request.initialValue,
            undefined,
          );
        }
      }
    }
  }
});

test('mounted source and target fields clear forbidden drafts after request initialization', async () => {
  for (const [Field, className, initial, clean] of [
    [SourceField, 'source', `${source}\n${blocked[3]}`, source],
    [TargetField, 'target', blocked[3], ''],
  ]) {
    let value;
    let restore;
    function Host() {
      [value, restore] = useState(initial);
      return h(Field, {
        field: { value, onChange: restore, disabled: false, controlProps: {} },
        scope: {},
        suggested: [],
      });
    }
    const view = await mount(h(Host));
    try {
      assert.equal(value, clean);
      assert.doesNotMatch(
        view.container.textContent,
        /%73ystem|viking:\/\/system/i,
      );
      assert.ok(
        view.container.querySelector(`.ov-viking-bot__compile-${className}`),
      );
      await act(async () => restore(blocked[4]));
      await settle();
      assert.equal(value, '');
      assert.doesNotMatch(
        view.container.textContent,
        /%73%79|viking:\/\/system/i,
      );
    } finally {
      await view.unmount();
    }
  }
});

test('system references and canonical filesystem suggestions cannot prefill a source', async () => {
  const references = [source, ...blocked].map((uri) => ({
    type: 'context',
    contextType: 'resource',
    uri,
  }));
  assert.deepEqual(
    sourceSuggestions(group([source, ...blocked]).cards[0], {
      parts: references,
    }),
    [source],
  );
  const fetch = recordingFetch(({ uri }) =>
    ok({
      uri: uri === source ? blocked[3] : uri,
      isDir: true,
    }),
  );
  const client = createOvClient({ fetch, baseURL: 'https://ov.test' });
  let value;
  function Host() {
    const [current, onChange] = useState('');
    value = current;
    return h(SourceField, {
      field: { value: current, onChange, disabled: false, controlProps: {} },
      scope: { client },
      suggested: [source, ...blocked],
    });
  }
  const view = await mount(h(Host));
  try {
    assert.equal(value, '');
    assert.deepEqual(
      fetch.calls
        .filter((call) => call.path.endsWith('/fs/stat'))
        .map((call) => call.uri),
      [source],
    );
  } finally {
    await view.unmount();
  }
});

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
