import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  card,
  input,
  mountHitl,
  openManualTarget,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

test('Wiki confirmation checks that a skill path has the expected entry type', async () => {
  for (const expectedDirectory of [true, false]) {
    const skill = `viking://agent/skills/llm-wiki${expectedDirectory ? '' : '/SKILL.md'}`;
    let isDirectory = !expectedDirectory;
    const fetch = recordingFetch(({ uri }) =>
      ok({ uri, isDir: uri === skill ? isDirectory : true }),
    );
    const view = await mountHitl(
      [
        card('compile_name', 'Name', { suggested_value: 'notes' }),
        card('compile_source', 'Source', {
          suggested_values: ['viking://resources/source'],
        }),
        card('compile_skill', 'Skill', {
          candidates: [{ uri: skill, label: 'Wiki' }],
        }),
        card('compile_target', 'Target', {
          suggested_value: 'viking://resources/notes_wiki',
        }),
      ],
      { fetch, locale: 'en-US' },
    );
    try {
      await view.start();
      await submit(view);
      await settle();
      assert.match(
        document.body.textContent,
        /Could not verify the compile skill/,
      );
      assert.equal(view.requests.length, 1);
      isDirectory = expectedDirectory;
      await submit(view);
      await settle();
      assert.equal(view.requests.length, 2);
    } finally {
      await view.unmount();
    }
  }
});

test('userId alone scopes same-origin output validation without a Provider', async () => {
  const fetch = recordingFetch(({ path, uri, init }) => {
    assert.equal(path, '/api/v1/fs/stat');
    assert.equal(uri, 'viking://resources/in-use');
    assert.equal(new Headers(init.headers).get('X-OpenViking-User'), 'user');
    return ok({ is_dir: false, uri });
  });
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  const view = await mountHitl(
    [
      card('compile_target', 'Target', {
        suggested_value: ' viking://resources/in-use/ ',
      }),
    ],
    {
      requestOptions: { userId: 'user' },
      locale: 'en-US',
    },
  );
  try {
    await view.start();
    await submit(view);
    // A single destination card goes straight to confirmation, so a failed check
    // surfaces as a notification rather than an inline form error.
    assert.match(
      document.querySelector('.ov-notification--error').textContent,
      /already exists as a file/,
    );
    assert.equal(fetch.calls.length, 1);
    assert.equal(view.requests.length, 1);
  } finally {
    globalThis.fetch = original;
    await view.unmount();
  }
});

test('custom chat keeps manual source URIs and blocks output overlap in both directions', async () => {
  const view = await mountHitl(
    [
      card('compile_target', 'Target', {
        suggested_value: 'viking://resources/docs/manual/wiki',
      }),
      card('compile_source', 'Sources'),
    ],
    { locale: 'en-US' },
  );
  try {
    await view.start();
    const source = view.container.querySelector('textarea[name=answer]');
    assert.ok(source);
    await input(source, 'viking://resources/docs%2Fwiki');
    await submit(view);
    assert.match(view.container.textContent, /viking:\/\//);
    await input(
      source,
      ' viking://resources/docs/manual/ \r\n\r\nviking://resources/docs/manual',
    );
    await submit(view);
    assert.equal(view.props.interaction.request.initialValue, undefined);
    assert.equal(
      view.container.querySelector(
        'input[value="viking://resources/docs/manual/wiki"]',
      ),
      null,
    );

    await openManualTarget(view);
    const enterDestination = (value) =>
      input(view.container.querySelector('input[name=custom-answer]'), value);
    await enterDestination('viking://resources/docs/manual/wiki');
    await submit(view);
    assert.match(view.container.textContent, /separate from every source/);
    await enterDestination('viking://resources/docs');
    await submit(view);
    assert.match(view.container.textContent, /separate from every source/);
    await enterDestination(' viking://resources/docs/manual/ ');
    await submit(view);
    assert.match(view.container.textContent, /separate from every source/);
    assert.equal(view.requests.length, 1);

    await enterDestination(' viking://resources/docs-wiki/ ');
    await submit(view);
    const answers = JSON.parse(view.requests[1].text).answers;
    assert.deepEqual(
      answers.map(({ value }) => value),
      ['viking://resources/docs-wiki', ['viking://resources/docs/manual']],
    );
  } finally {
    await view.unmount();
  }
});
